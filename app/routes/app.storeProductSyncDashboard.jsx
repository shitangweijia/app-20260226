import { useEffect, useMemo, useRef, useState } from "react";
import { useFetcher, useLoaderData, useRevalidator } from "react-router";
import { authenticate } from "../shopify.server";

/**
 * 店铺同步看板 v3.3（2026-12）
 *
 * 历史修复：
 * 1. Connection 没有 totalCount → 根级 productsCount / ordersCount / customersCount
 *    （limit: null 解除 10000 上限，需 apiVersion >= 2025-07）
 * 2. Customer 没有 ordersCount → 正确字段 numberOfOrders
 * 3. .toUpper() → .toUpperCase()
 * 4. 权限容错：商品 / 订单 / 客户 / 权限自检 / locations 五段独立查询，
 *    任一字段 Access denied 不会连累其它 tab；页面直接显示实际授予与缺少的 scopes
 *
 * v3 新增：商品行内编辑（最低价 + 库存）→ 保存写回 Shopify
 * - 价格写的是「当前最低价对应的那个 variant」的 price（product 本身没有 price 字段）
 * - 库存写的是该 variant 的 inventoryItem 在第一个 location 上的 available 数量
 * - 用 useFetcher 提交到同文件的 action，提交成功后 React Router 自动重跑 loader
 * - 编辑态下暂停 30 秒自动刷新，避免输入被冲掉
 *
 * v3.1 修复：productVariantUpdate 在新版 Admin GraphQL 中已被移除
 * （报 "Field 'productVariantUpdate' doesn't exist on type 'Mutation'"），
 * 改用 productVariantsBulkUpdate(productId, variants)，需要额外带上 productId。
 * 同时把两次写操作改成串行：价格失败就立即返回，不再写库存，
 * 避免「页面提示保存失败、但库存其实已经改了」的半提交状态。
 *
 * v3.2 修复：库存输入框整列灰掉的原因不再沉默。
 * 商品变体没勾「跟踪数量」时 Shopify 根本没有可写的库存级别，
 * 所以编辑态会直接给一个「开启跟踪」按钮，点了之后
 * 用 productVariantsBulkUpdate 的 inventoryItem.tracked = true 打开开关，
 * 刷新后输入框即可编辑。stocked-at-location 失败时错误文案会给出下一步。
 *
 * v3.3 修复：后台已勾「跟踪数量」、保存却仍提示「未开启跟踪」的误报。
 * 根因是 action 把客户端 FormData 里的 inventoryTracked（loader 快照）当硬门槛，
 * 且把 tracked / inventoryItemId / locationId 三个条件用「或」糊成一句文案。
 * 改法：只要两个 ID 齐就直接发 inventorySetQuantities，让 Shopify 的 userErrors
 * 给真相；缺 ID 时分别点名是哪个缺；失败文案按 track / activate 分别给下一步。
 *
 * 配套 shopify.app.toml（缺一不可，改完必须重启 dev 并在开发店重新批准）：
 *   scopes = "read_customers,read_orders,read_products,read_inventory,read_locations,write_products,write_inventory,write_metaobject_definitions,write_metaobjects"
 *
 * shopify.server.ts 的 apiVersion 建议 >= 2025-07（决定 Admin GraphQL 版本；
 * shopify.app.toml 里的 [webhooks] api_version 只管 webhook payload，别改错地方）。
 * 若 GraphiQL 提示 productVariantsBulkUpdate 不存在，说明 apiVersion 过低，升版本即可；
 * 若提示 inventorySetQuantities 不存在，同样升到 2025-07+。
 */
const PRODUCTS_QUERY = `#graphql
  query SyncProducts {
    productsCount(limit: null) { count precision }
    products(first: 10, sortKey: UPDATED_AT, reverse: true) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          title
          handle
          status
          updatedAt
          totalInventory
          images(first: 1) { edges { node { url } } }
          variants(first: 50) {
            edges {
              node {
                id
                price
                inventoryQuantity
                inventoryItem { id tracked }
              }
            }
          }
        }
      }
    }
  }
`;

const ORDERS_QUERY = `#graphql
  query SyncOrders {
    ordersCount(limit: null) { count precision }
    orders(first: 10, sortKey: CREATED_AT, reverse: true) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          name
          createdAt
          displayFinancialStatus
          displayFulfillmentStatus
          customer { displayName email }
          totalPriceSet { shopMoney { amount currencyCode } }
        }
      }
    }
  }
`;

const CUSTOMERS_QUERY = `#graphql
  query SyncCustomers {
    customersCount(limit: null) { count precision }
    customers(first: 10, sortKey: CREATED_AT, reverse: true) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          displayName
          email
          numberOfOrders
          amountSpent { amount currencyCode }
          createdAt
          image { url }
        }
      }
    }
  }
`;

// 单独拆出来：缺 read_locations 时只影响库存编辑，不会把商品列表一起拖挂
const LOCATIONS_QUERY = `#graphql
  query SyncLocations {
    locations(first: 1) { edges { node { id name } } }
  }
`;

const REQUIRED_SCOPES = [
  "read_products",
  "read_orders",
  "read_customers",
  "read_inventory",
  "read_locations",
  "write_products",
  "write_inventory",
];

function hasScope(granted, scope) {
  if (granted.includes(scope)) return true;
  // write_products 隐含 read_products，write_orders 隐含 read_orders，依此类推
  if (scope.startsWith("read_")) return granted.includes("write_" + scope.slice(5));
  return false;
}

// 不需要任何额外权限，用来读取「店铺实际授予」的 scope 列表
const SCOPES_QUERY = `#graphql
  query GrantedScopes {
    currentAppInstallation {
      accessScopes { handle }
    }
  }
`;

/* ------------------------------------------------------------------ *
 * 写操作：价格 + 库存
 * ------------------------------------------------------------------ */

// 改价：productVariantUpdate 已从新版 Admin GraphQL 移除，改用 productVariantsBulkUpdate
// 它挂在 productId 上，variants 数组里用 id 指定要改的那个变体；
// 只传 id + price，别带其它字段，避免覆盖变体上的其它数据。
// 需要 write_products（已声明）。
const PRODUCT_VARIANTS_BULK_UPDATE = `#graphql
  mutation UpdateVariantPrice($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { id price }
      userErrors { field message }
    }
  }
`;

// 绝对值设库存（不是增量），正好对应输入框语义
const INVENTORY_SET_QUANTITIES = `#graphql
  mutation SetInventoryQuantity($input: InventorySetQuantitiesInput!) {
    inventorySetQuantities(input: $input) {
      inventoryAdjustmentGroup { createdAt reason }
      userErrors { field message }
    }
  }
`;

// 打开变体的「跟踪数量 / Track quantity」开关。
// 后台位置：商品 → 变体 → Inventory 区 → Track quantity；
// API 侧等价写法就是 InventoryItemInput.tracked = true。
// 用 productVariantsBulkUpdate 可以一次改多个变体，这里只改当前那一个。
const ENABLE_INVENTORY_TRACKING = `#graphql
  mutation EnableInventoryTracking($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { id inventoryItem { id tracked } }
      userErrors { field message }
    }
  }
`;

function friendlyError(label, message) {
  const hint = /Access denied/i.test(message)
    ? "；请在 shopify.app.toml 的 [access_scopes] 补齐对应 scope，重启 shopify app dev 并在开发店重新批准授权"
    : "";
  return `${label}读取失败${hint}：${message}`;
}

// 单独请求 + 吞掉错误：缺权限时返回空数据 + 一条可读提示
async function safeGraphql(admin, query, label) {
  try {
    const response = await admin.graphql(query);
    const body = await response.json();
    if (body.errors?.length) {
      return {
        data: null,
        error: friendlyError(
          label,
          body.errors.map((error) => error.message).join(" / "),
        ),
      };
    }
    return { data: body.data ?? null, error: null };
  } catch (err) {
    return {
      data: null,
      error: friendlyError(
        label,
        err instanceof Error ? err.message : String(err),
      ),
    };
  }
}

// 写操作必须读 userErrors：HTTP 200 也可能被业务拒绝
async function runMutation(admin, query, variables, label) {
  try {
    const response = await admin.graphql(query, { variables });
    const body = await response.json();
    if (body.errors?.length) {
      return {
        ok: false,
        error: `${label}：${body.errors.map((e) => e.message).join(" / ")}`,
      };
    }
    const payload = Object.values(body.data ?? {})[0];
    const userErrors = payload?.userErrors ?? [];
    if (userErrors.length) {
      return {
        ok: false,
        error: `${label}：${userErrors.map((e) => e.message).join(" / ")}`,
      };
    }
    return { ok: true, error: null };
  } catch (err) {
    return {
      ok: false,
      error: `${label}：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/* ------------------------------------------------------------------ *
 * Loader
 * ------------------------------------------------------------------ */
export async function loader({ request }) {
  const { admin, session } = await authenticate.admin(request);

  // 五段并行、互不牵连；最后一段用于自检实际授予的 scopes
  const [p, o, c, s, l] = await Promise.all([
    safeGraphql(admin, PRODUCTS_QUERY, "商品数据"),
    safeGraphql(admin, ORDERS_QUERY, "订单数据"),
    safeGraphql(admin, CUSTOMERS_QUERY, "客户数据"),
    safeGraphql(admin, SCOPES_QUERY, "权限自检"),
    safeGraphql(admin, LOCATIONS_QUERY, "库存地点"),
  ]);

  const grantedScopes = (
    s.data?.currentAppInstallation?.accessScopes ?? []
  ).map((scope) => scope.handle);

  const missingScopes = REQUIRED_SCOPES.filter(
    (scope) => !hasScope(grantedScopes, scope),
  );

  const warnings = [p.error, o.error, c.error, s.error, l.error].filter(Boolean);
  if (grantedScopes.length > 0 && missingScopes.length > 0) {
    warnings.unshift(
      `当前店铺尚未授予：${missingScopes.join("、")}。` +
        `shopify.app.toml 已声明这些权限，但已安装的 App 需要重新打开并批准新增权限才会生效` +
        `（必要时把 App 从开发店卸载后重装）。`,
    );
  }

  const locationNode = l.data?.locations?.edges?.[0]?.node ?? null;
  const locationId = locationNode?.id ?? "";
  if (!l.error && !locationId) {
    warnings.push("未读取到可用 location，库存编辑将被禁用（价格编辑不受影响）");
  }

  const productsConnection = p.data?.products ?? { edges: [] };
  const ordersConnection = o.data?.orders ?? { edges: [] };
  const customersConnection = c.data?.customers ?? { edges: [] };

  const products = productsConnection.edges.map(({ node }) => {
    const variants = node.variants.edges.map((edge) => edge.node);
    const priced = variants.filter((v) => v.price != null);
    const cheapest = priced.length
      ? priced.reduce(
          (min, v) => (Number(v.price) < Number(min.price) ? v : min),
          priced[0],
        )
      : null;

    return {
      id: node.id,
      numericId: node.id.split("/").pop(),
      title: node.title,
      handle: node.handle,
      status: node.status,
      inventory: node.totalInventory ?? 0,
      updatedAt: node.updatedAt,
      imageUrl: node.images.edges[0]?.node?.url ?? null,
      // 展示用：本页所有变体里的最低价
      minPrice: cheapest ? Number(cheapest.price) : null,
      // 写回用：最低价那个变体的 GID / 库存项 / 是否跟踪库存
      variantId: cheapest?.id ?? null,
      inventoryItemId: cheapest?.inventoryItem?.id ?? null,
      inventoryTracked: cheapest?.inventoryItem?.tracked === true,
      inventoryQuantity: cheapest?.inventoryQuantity ?? 0,
      variantCount: variants.length,
    };
  });

  const orders = ordersConnection.edges.map(({ node }) => ({
    id: node.id,
    numericId: node.id.split("/").pop(),
    name: node.name,
    createdAt: node.createdAt,
    customerName: node.customer?.displayName || "访客",
    customerEmail: node.customer?.email || "",
    financialStatus: node.displayFinancialStatus,
    fulfillmentStatus: node.displayFulfillmentStatus,
    amount: Number(node.totalPriceSet?.shopMoney?.amount || 0),
    currencyCode: node.totalPriceSet?.shopMoney?.currencyCode || "",
  }));

  const customers = customersConnection.edges.map(({ node }) => ({
    id: node.id,
    numericId: node.id.split("/").pop(),
    name: node.displayName,
    email: node.email || "",
    // 正确字段名：numberOfOrders（不是 ordersCount）
    ordersCount: Number(node.numberOfOrders ?? 0),
    amountSpent: Number(node.amountSpent?.amount || 0),
    currencyCode: node.amountSpent?.currencyCode || "",
    imageUrl: node.image?.url || null,
    createdAt: node.createdAt,
  }));

  const inventoryTotal = products.reduce(
    (total, product) => total + product.inventory,
    0,
  );

  const orderRevenue = orders.reduce(
    (total, order) => total + order.amount,
    0,
  );

  const currencyCode =
    orders[0]?.currencyCode ||
    customers[0]?.currencyCode ||
    "CNY";

  return {
    shop: session?.shop || "",
    locationId,
    locationName: locationNode?.name || "",
    products,
    orders,
    customers,
    warnings,
    grantedScopes,
    missingScopes,
    summary: {
      productCount: Number(p.data?.productsCount?.count ?? 0),
      orderCount: Number(o.data?.ordersCount?.count ?? 0),
      customerCount: Number(c.data?.customersCount?.count ?? 0),
      countPrecision: {
        products: p.data?.productsCount?.precision ?? "EXACT",
        orders: o.data?.ordersCount?.precision ?? "EXACT",
        customers: c.data?.customersCount?.precision ?? "EXACT",
      },
      inventoryTotal,
      orderRevenue,
      currencyCode,
      activeProducts: products.filter(
        (product) => product.status === "ACTIVE",
      ).length,
      lowInventoryProducts: products.filter(
        (product) => product.inventory > 0 && product.inventory <= 5,
      ).length,
      outOfStockProducts: products.filter(
        (product) => product.inventory <= 0,
      ).length,
    },
  };
}

/* ------------------------------------------------------------------ *
 * Action：保存行内编辑
 * ------------------------------------------------------------------ */
export async function action({ request }) {
  let admin;
  try {
    ({ admin } = await authenticate.admin(request));
  } catch {
    return { ok: false, error: "登录态已失效，请重新打开 App 完成授权" };
  }

  const fd = await request.formData();
  const intent = String(fd.get("intent") || "");

  // 分支 1：打开变体的「跟踪数量」开关（库存列灰掉时的那个按钮）
  if (intent === "enableTracking") {
    const productId = String(fd.get("productId") || "");
    const variantId = String(fd.get("variantId") || "");
    if (!productId || !variantId) {
      return {
        ok: false,
        intent,
        error: "缺少 productId 或变体 ID，无法开启库存跟踪",
      };
    }
    const result = await runMutation(
      admin,
      ENABLE_INVENTORY_TRACKING,
      {
        productId,
        variants: [{ id: variantId, inventoryItem: { tracked: true } }],
      },
      "开启库存跟踪",
    );
    return { ...result, intent };
  }

  if (intent !== "saveProduct") {
    return { ok: false, error: "未知操作" };
  }

  const productId = String(fd.get("productId") || "");
  const variantId = String(fd.get("variantId") || "");
  const inventoryItemId = String(fd.get("inventoryItemId") || "");
  const locationId = String(fd.get("locationId") || "");
  // 只用于提示文案，不再作为「能不能写库存」的硬门槛：
  // 这是页面加载那一刻的快照，后台刚改过 / 改的是别的变体时它必然过期。
  const tracked = fd.get("inventoryTracked") === "true";
  const priceRaw = String(fd.get("price") || "").trim();
  const inventoryRaw = String(fd.get("inventory") || "").trim();

  // 前端 type="number" 只是体验，校验必须放服务端
  if (!productId || !variantId) {
    return { ok: false, error: "缺少 productId 或可用变体，无法改价" };
  }
  if (!/^\d+(\.\d+)?$/.test(priceRaw) || Number(priceRaw) < 0) {
    return { ok: false, error: "价格必须是不小于 0 的纯数字（不要带货币符号）" };
  }

  // 不再信客户端声明的 tracked：ID 齐就直接写，
  // 真没开跟踪时 Shopify 会在 userErrors 里明说，比客户端快照可靠。
  const canWriteInventory = !!inventoryItemId && !!locationId;
  let quantity = 0;
  if (canWriteInventory) {
    if (!/^\d+$/.test(inventoryRaw)) {
      return { ok: false, error: "库存必须是不小于 0 的整数" };
    }
    quantity = Number(inventoryRaw);
    if (!Number.isSafeInteger(quantity)) {
      return { ok: false, error: "库存数值过大" };
    }
  }

  // 先写价格；失败立即返回，不再写库存，避免半提交
  const priceResult = await runMutation(
    admin,
    PRODUCT_VARIANTS_BULK_UPDATE,
    {
      productId,
      variants: [{ id: variantId, price: priceRaw }],
    },
    "价格更新",
  );
  if (!priceResult.ok) return { ...priceResult, intent: "saveProduct" };

  if (!canWriteInventory) {
    const missing = [
      !inventoryItemId &&
        "inventoryItemId 为空（检查 read_inventory 权限，以及 PRODUCTS_QUERY 里 inventoryItem { id } 是否返回）",
      !locationId &&
        "locationId 为空（检查 read_locations 是否已授权、店铺是否已设置地点）",
    ].filter(Boolean);
    return {
      ok: true,
      intent: "saveProduct",
      error: null,
      info:
        `价格已保存；本次没写库存，因为：${missing.join("；")}。` +
        (tracked
          ? ""
          : " 另外页面快照仍显示该变体未开跟踪——若你刚在 Shopify 后台改过，请先点「取消」退出编辑、刷新 App 页面再重新编辑。"),
    };
  }

  const inventoryResult = await runMutation(
    admin,
    INVENTORY_SET_QUANTITIES,
    {
      input: {
        name: "available",
        reason: "correction",
        ignoreCompareQuantity: true,
        quantities: [{ inventoryItemId, locationId, quantity }],
      },
    },
    "库存更新",
  );

  if (!inventoryResult.ok) {
    // 价格已经写进去了，必须说清楚，别让用户以为「整个保存都失败了」
    const hint = /not stocked|could not be found|activate/i.test(
      inventoryResult.error,
    )
      ? "（多半是该变体还没在 location 上激活：去商品页 Inventory 区点 Edit locations 激活，或在 GraphiQL 跑 inventoryActivate）"
      : /track/i.test(inventoryResult.error)
        ? "（Shopify 说该变体没开跟踪：若刚在后台改过，先取消编辑并刷新 App 页面；或点本行「开启跟踪」按钮）"
        : "";
    return {
      ok: false,
      intent: "saveProduct",
      error: `价格已保存，但${inventoryResult.error}${hint}。请刷新后重新编辑一次核对库存`,
    };
  }

  return { ok: true, intent: "saveProduct", error: null, info: null };
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */
function formatDate(value) {
  return new Date(value).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Shanghai",
  });
}

function formatAmount(amount, currencyCode) {
  return new Intl.NumberFormat("zh-CN", {
    style: "currency",
    currency: currencyCode || "CNY",
    maximumFractionDigits: 2,
  }).format(amount);
}

// 组装提交数据；FormData 最稳，不依赖 fetcher.submit 对普通对象的序列化行为
function buildFormData(product, price, inventory, locationId) {
  const fd = new FormData();
  fd.set("intent", "saveProduct");
  fd.set("productId", product.id);
  fd.set("variantId", product.variantId || "");
  fd.set("inventoryItemId", product.inventoryItemId || "");
  fd.set("locationId", locationId || "");
  fd.set("inventoryTracked", product.inventoryTracked ? "true" : "false");
  fd.set("price", price);
  fd.set("inventory", inventory);
  return fd;
}

// 「开启跟踪」按钮用的表单，只带最少的两个 ID
function buildEnableTrackingFormData(product) {
  const fd = new FormData();
  fd.set("intent", "enableTracking");
  fd.set("productId", product.id);
  fd.set("variantId", product.variantId || "");
  return fd;
}

function StatusBadge({ children, tone = "neutral" }) {
  return (
    <span className={`sync-badge sync-badge-${tone}`}>
      {children}
    </span>
  );
}

/* ------------------------------------------------------------------ *
 * 页面
 * ------------------------------------------------------------------ */
export default function ShopSyncDashboard() {
  const {
    shop,
    locationId = "",
    locationName = "",
    products,
    orders,
    customers,
    summary,
    warnings = [],
    grantedScopes = [],
    missingScopes = [],
  } = useLoaderData();

  const revalidator = useRevalidator();
  const fetcher = useFetcher();
  // 单独一个 fetcher 处理「开启跟踪」，避免它的结果把编辑态清掉
  const trackingFetcher = useFetcher();

  const [tab, setTab] = useState("products");
  const [search, setSearch] = useState("");
  const [secondsLeft, setSecondsLeft] = useState(30);

  // 行内编辑状态：单行编辑，用 id + 两份草稿即可
  const [editingId, setEditingId] = useState(null);
  const [draftPrice, setDraftPrice] = useState("");
  const [draftInventory, setDraftInventory] = useState("");
  const [formError, setFormError] = useState("");
  const [formInfo, setFormInfo] = useState("");

  // 给 30 秒轮询读，避免把 editingId 塞进依赖导致计时器反复重建
  const editingRef = useRef(null);
  useEffect(() => {
    editingRef.current = editingId;
  }, [editingId]);

  useEffect(() => {
    const interval = setInterval(() => {
      setSecondsLeft((seconds) => {
        if (seconds <= 1) {
          // 正在编辑时跳过本次刷新，倒计时照走
          if (!editingRef.current) revalidator.revalidate();
          return 30;
        }
        return seconds - 1;
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [revalidator]);

  // 保存结束后：成功清编辑态（loader 已被 fetcher 自动重跑），失败显示错误
  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data) return;
    if (fetcher.data.ok) {
      setEditingId(null);
      setFormError("");
      setFormInfo(fetcher.data.info || "");
    } else {
      setFormError(fetcher.data.error || "保存失败");
      setFormInfo("");
    }
  }, [fetcher.state, fetcher.data]);

  // 「开启跟踪」成功后 loader 自动重跑，输入框会变可用；编辑态保留
  useEffect(() => {
    if (trackingFetcher.state !== "idle" || !trackingFetcher.data) return;
    if (trackingFetcher.data.ok) {
      setFormError("");
      setFormInfo(
        "已开启「跟踪数量」，loader 已自动重跑，库存输入框现在可直接填写并保存",
      );
    } else {
      setFormInfo("");
      setFormError(trackingFetcher.data.error || "开启库存跟踪失败");
    }
  }, [trackingFetcher.state, trackingFetcher.data]);

  const startEdit = (product) => {
    setEditingId(product.id);
    setDraftPrice(product.minPrice === null ? "" : String(product.minPrice));
    setDraftInventory(String(product.inventoryQuantity ?? 0));
    setFormError("");
    setFormInfo("");
  };

  const cancelEdit = () => {
    setEditingId(null);
    setFormError("");
    setFormInfo("");
  };

  const busy =
    revalidator.state !== "idle" ||
    fetcher.state !== "idle" ||
    trackingFetcher.state !== "idle";

  // 本页有多少商品没开「跟踪数量」，用来给一条明确提示
  const untrackedCount = products.filter(
    (product) => product.variantId && !product.inventoryTracked,
  ).length;

  const visibleProducts = useMemo(() => {
    const keyword = search.trim().toLowerCase();

    if (!keyword) return products;

    return products.filter((product) =>
      `${product.title} ${product.handle}`
        .toLowerCase()
        .includes(keyword),
    );
  }, [products, search]);

  const visibleOrders = useMemo(() => {
    const keyword = search.trim().toLowerCase();

    if (!keyword) return orders;

    return orders.filter((order) =>
      `${order.name} ${order.customerName} ${order.customerEmail}`
        .toLowerCase()
        .includes(keyword),
    );
  }, [orders, search]);

  const visibleCustomers = useMemo(() => {
    const keyword = search.trim().toLowerCase();

    if (!keyword) return customers;

    return customers.filter((customer) =>
      `${customer.name} ${customer.email}`
        .toLowerCase()
        .includes(keyword),
    );
  }, [customers, search]);

  const storeSlug = shop.replace(/\.myshopify\.com$/, "");

  const openAdmin = (type, numericId) =>
    storeSlug
      ? `https://admin.shopify.com/store/${storeSlug}/${type}/${numericId}`
      : null;

  return (
    <div className="sync-dashboard">
      <style>{DASHBOARD_CSS}</style>

      <header className="sync-header">
        <div>
          <h1>店铺同步看板</h1>
          <p>
            查看商品、订单和客户的实时概况。
            <strong> 每 30 秒自动同步一次（编辑时不打断）。</strong>
          </p>
        </div>

        <div className="sync-actions">
          <StatusBadge tone={busy ? "warning" : "ok"}>
            {busy ? "正在同步" : `将在 ${secondsLeft} 秒后刷新`}
          </StatusBadge>

          <button
            type="button"
            className="sync-button sync-button-primary"
            onClick={() => {
              setSecondsLeft(30);
              revalidator.revalidate();
            }}
            disabled={busy || editingId !== null}
          >
            立即同步
          </button>
        </div>
      </header>

      {warnings.length > 0 && (
        <div className="sync-warning">
          <strong>部分数据未能加载（其余功能可正常使用）</strong>
          <ul>
            {warnings.map((message, index) => (
              <li key={index}>{message}</li>
            ))}
          </ul>
          {grantedScopes.length > 0 && (
            <div className="sync-scopes">
              <span>
                已授予：<code>{grantedScopes.join(", ") || "（无）"}</code>
              </span>
              <span>
                缺少：<code>{missingScopes.join(", ") || "无 🎉"}</code>
              </span>
            </div>
          )}
        </div>
      )}

      {untrackedCount > 0 && locationId && (
        <div className="sync-form-note is-info">
          本页有 {untrackedCount} 个商品未开启「跟踪数量」，所以库存列暂时不可编辑。
          点任一行的「编辑」，库存格旁会出现「开启跟踪」按钮（等同于后台
          商品 → 变体 → Inventory → 勾选 Track quantity）。若你是在 Shopify 后台改的，
          请先「取消」退出编辑并刷新本页——编辑态会暂停 30 秒自动同步，页面拿的是旧快照。
        </div>
      )}

      {(formError || formInfo) && (
        <div className={`sync-form-note ${formError ? "is-error" : "is-info"}`}>
          {formError || formInfo}
        </div>
      )}

      <section className="sync-summary">
        <SummaryCard
          label="商品总数"
          value={summary.productCount}
          note={`本页 10 个中上架 ${summary.activeProducts}`}
          tone="blue"
        />

        <SummaryCard
          label="订单总数"
          value={summary.orderCount}
          note="店铺历史订单"
          tone="purple"
        />

        <SummaryCard
          label="客户总数"
          value={summary.customerCount}
          note="店铺历史客户"
          tone="green"
        />

        <SummaryCard
          label="本页库存合计"
          value={summary.inventoryTotal}
          note={`本页 ${summary.lowInventoryProducts} 个低库存，${summary.outOfStockProducts} 个缺货`}
          tone="orange"
        />

        <SummaryCard
          label="最近订单金额"
          value={formatAmount(
            summary.orderRevenue,
            summary.currencyCode,
          )}
          note="当前最近 10 个订单"
          tone="red"
        />
      </section>

      <section className="sync-toolbar">
        <div className="sync-tabs">
          <button
            type="button"
            className={tab === "products" ? "active" : ""}
            onClick={() => setTab("products")}
          >
            商品
          </button>

          <button
            type="button"
            className={tab === "orders" ? "active" : ""}
            onClick={() => setTab("orders")}
          >
            订单
          </button>

          <button
            type="button"
            className={tab === "customers" ? "active" : ""}
            onClick={() => setTab("customers")}
          >
            客户
          </button>
        </div>

        <input
          className="sync-search"
          type="search"
          placeholder={
            tab === "products"
              ? "搜索商品名称或 Handle"
              : tab === "orders"
                ? "搜索订单号或客户"
                : "搜索客户名称或邮箱"
          }
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      </section>

      <section className="sync-panel">
        {tab === "products" && (
          <div className="sync-table-wrapper">
            <table className="sync-table">
              <thead>
                <tr>
                  <th>商品</th>
                  <th>状态</th>
                  <th>最低价</th>
                  <th>库存</th>
                  <th>更新时间</th>
                  <th>操作</th>
                </tr>
              </thead>

              <tbody>
                {visibleProducts.map((product) => {
                  const isEditing = editingId === product.id;
                  const noLocation = !locationId;
                  const noInventoryItem = !product.inventoryItemId;
                  const notTracked = !product.inventoryTracked;
                  const inventoryDisabled =
                    noLocation || noInventoryItem || notTracked;
                  const canEnableTracking =
                    !noLocation &&
                    !noInventoryItem &&
                    notTracked &&
                    !!product.variantId;
                  const adminUrl = openAdmin("products", product.numericId);

                  return (
                    <tr key={product.id}>
                      <td>
                        <div className="sync-product">
                          {product.imageUrl ? (
                            <img
                              src={product.imageUrl}
                              alt=""
                              className="sync-image"
                            />
                          ) : (
                            <div className="sync-image sync-image-empty">
                              无图
                            </div>
                          )}

                          <div>
                            <strong>{product.title}</strong>
                            <small>/{product.handle}</small>
                          </div>
                        </div>
                      </td>

                      <td>
                        <StatusBadge
                          tone={
                            product.status === "ACTIVE"
                              ? "ok"
                              : "neutral"
                          }
                        >
                          {product.status}
                        </StatusBadge>
                      </td>

                      {/* 最低价：编辑态 → 输入框；非编辑态 → 格式化金额 */}
                      <td>
                        {isEditing ? (
                          <input
                            className="sync-input"
                            type="number"
                            min="0"
                            step="0.01"
                            value={draftPrice}
                            onChange={(event) =>
                              setDraftPrice(event.target.value)
                            }
                            aria-label="最低价"
                            placeholder="0.00"
                          />
                        ) : product.minPrice === null ? (
                          "—"
                        ) : (
                          formatAmount(
                            product.minPrice,
                            summary.currencyCode,
                          )
                        )}
                      </td>

                      {/* 库存：未开「跟踪数量」时给按钮，不再只是默默灰掉 */}
                      <td>
                        {isEditing ? (
                          <div className="sync-inventory-cell">
                            <input
                              className="sync-input"
                              type="number"
                              min="0"
                              step="1"
                              value={draftInventory}
                              disabled={inventoryDisabled}
                              title={
                                noLocation
                                  ? "未读取到可用 location：请确认 read_locations 已授权、店铺已设置地点"
                                  : noInventoryItem
                                    ? "该变体没有 inventoryItem"
                                    : notTracked
                                      ? "该变体未开启「跟踪数量」，点右侧按钮开启后即可编辑"
                                      : `写入到 ${locationName || "默认地点"}`
                              }
                              onChange={(event) =>
                                setDraftInventory(event.target.value)
                              }
                              aria-label="库存"
                            />

                            {canEnableTracking && (
                              <button
                                type="button"
                                className="sync-mini-btn sync-mini-btn-link"
                                disabled={trackingFetcher.state !== "idle"}
                                title="等同于后台：商品 → 变体 → Inventory → 勾选 Track quantity"
                                onClick={() =>
                                  trackingFetcher.submit(
                                    buildEnableTrackingFormData(product),
                                    { method: "post" },
                                  )
                                }
                              >
                                {trackingFetcher.state !== "idle"
                                  ? "开启中…"
                                  : "开启跟踪"}
                              </button>
                            )}

                            {noLocation && (
                              <span className="sync-cell-hint">
                                缺 location：检查 read_locations 权限
                              </span>
                            )}
                          </div>
                        ) : (
                          <StatusBadge
                            tone={
                              product.inventory <= 0
                                ? "danger"
                                : product.inventory <= 5
                                  ? "warning"
                                  : "ok"
                            }
                          >
                            {product.inventory}
                          </StatusBadge>
                        )}
                      </td>

                      <td>{formatDate(product.updatedAt)}</td>

                      <td>
                        <div className="sync-row-actions">
                          {isEditing ? (
                            <>
                              <button
                                type="button"
                                className="sync-mini-btn sync-mini-btn-primary"
                                disabled={fetcher.state !== "idle"}
                                onClick={() =>
                                  fetcher.submit(
                                    buildFormData(
                                      product,
                                      draftPrice,
                                      draftInventory,
                                      locationId,
                                    ),
                                    { method: "post" },
                                  )
                                }
                              >
                                {fetcher.state !== "idle" ? "保存中…" : "保存"}
                              </button>
                              <button
                                type="button"
                                className="sync-mini-btn"
                                onClick={cancelEdit}
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="sync-mini-btn"
                              disabled={!product.variantId}
                              title={
                                product.variantId
                                  ? "编辑这一行的最低价与库存"
                                  : "该商品没有变体，无法编辑"
                              }
                              onClick={() => startEdit(product)}
                            >
                              编辑
                            </button>
                          )}

                          {adminUrl && (
                            <a
                              href={adminUrl}
                              target="_blank"
                              rel="noreferrer"
                            >
                              查看
                            </a>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}

                {visibleProducts.length === 0 && (
                  <EmptyRow
                    columns={6}
                    text="没有找到匹配的商品"
                  />
                )}
              </tbody>
            </table>
          </div>
        )}

        {tab === "orders" && (
          <div className="sync-table-wrapper">
            <table className="sync-table">
              <thead>
                <tr>
                  <th>订单号</th>
                  <th>客户</th>
                  <th>金额</th>
                  <th>付款状态</th>
                  <th>履约状态</th>
                  <th>时间</th>
                  <th />
                </tr>
              </thead>

              <tbody>
                {visibleOrders.map((order) => (
                  <tr key={order.id}>
                    <td>
                      <strong>{order.name}</strong>
                    </td>

                    <td>
                      <strong>{order.customerName}</strong>
                      {order.customerEmail && (
                        <small>{order.customerEmail}</small>
                      )}
                    </td>

                    <td>
                      {formatAmount(
                        order.amount,
                        order.currencyCode,
                      )}
                    </td>

                    <td>
                      <StatusBadge
                        tone={
                          order.financialStatus === "PAID"
                            ? "ok"
                            : "warning"
                        }
                      >
                        {order.financialStatus}
                      </StatusBadge>
                    </td>

                    <td>{order.fulfillmentStatus}</td>
                    <td>{formatDate(order.createdAt)}</td>

                    <td>
                      <a
                        href={openAdmin("orders", order.numericId)}
                        target="_blank"
                        rel="noreferrer"
                      >
                        查看
                      </a>
                    </td>
                  </tr>
                ))}

                {visibleOrders.length === 0 && (
                  <EmptyRow
                    columns={7}
                    text="没有找到匹配的订单"
                  />
                )}
              </tbody>
            </table>
          </div>
        )}

        {tab === "customers" && (
          <div className="sync-table-wrapper">
            <table className="sync-table">
              <thead>
                <tr>
                  <th>客户</th>
                  <th>邮箱</th>
                  <th>订单数</th>
                  <th>累计消费</th>
                  <th>注册时间</th>
                  <th />
                </tr>
              </thead>

              <tbody>
                {visibleCustomers.map((customer) => (
                  <tr key={customer.id}>
                    <td>
                      <div className="sync-customer">
                        {customer.imageUrl ? (
                          <img
                            src={customer.imageUrl}
                            alt=""
                            className="sync-avatar"
                          />
                        ) : (
                          <div className="sync-avatar sync-avatar-empty">
                            {(customer.name || "?").charAt(0).toUpperCase()}
                          </div>
                        )}

                        <strong>{customer.name}</strong>
                      </div>
                    </td>

                    <td>{customer.email || "—"}</td>
                    <td>{customer.ordersCount}</td>

                    <td>
                      {formatAmount(
                        customer.amountSpent,
                        customer.currencyCode,
                      )}
                    </td>

                    <td>{formatDate(customer.createdAt)}</td>

                    <td>
                      <a
                        href={openAdmin(
                          "customers",
                          customer.numericId,
                        )}
                        target="_blank"
                        rel="noreferrer"
                      >
                        查看
                      </a>
                    </td>
                  </tr>
                ))}

                {visibleCustomers.length === 0 && (
                  <EmptyRow
                    columns={6}
                    text="没有找到匹配的客户"
                  />
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function SummaryCard({ label, value, note, tone }) {
  return (
    <div className={`sync-card sync-card-${tone}`}>
      <span>{label}</span>
      <strong>{value}</strong>
      <small>{note}</small>
    </div>
  );
}

function EmptyRow({ columns, text }) {
  return (
    <tr>
      <td colSpan={columns} className="sync-empty">
        {text}
      </td>
    </tr>
  );
}

const DASHBOARD_CSS = `
.sync-dashboard {
  min-height: 100vh;
  box-sizing: border-box;
  padding: 24px;
  background: #f6f6f7;
  color: #202223;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}

.sync-dashboard * {
  box-sizing: border-box;
}

.sync-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  margin-bottom: 20px;
}

.sync-header h1 {
  margin: 0 0 6px;
  font-size: 24px;
}

.sync-header p {
  margin: 0;
  color: #6d7175;
  font-size: 13px;
}

.sync-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.sync-button {
  min-height: 36px;
  border: 1px solid #c9cccf;
  border-radius: 8px;
  padding: 8px 14px;
  background: #fff;
  color: #202223;
  cursor: pointer;
}

.sync-button-primary {
  border-color: #303030;
  background: #303030;
  color: #fff;
}

.sync-button:disabled {
  opacity: 0.55;
  cursor: wait;
}

.sync-summary {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 12px;
  margin-bottom: 16px;
}

.sync-card {
  display: flex;
  flex-direction: column;
  min-height: 120px;
  padding: 16px;
  border: 1px solid #e1e3e5;
  border-left-width: 4px;
  border-radius: 10px;
  background: #fff;
}

.sync-card span {
  color: #6d7175;
  font-size: 12px;
}

.sync-card strong {
  margin: 10px 0 8px;
  font-size: 24px;
  overflow-wrap: anywhere;
}

.sync-card small {
  color: #8c9196;
  font-size: 12px;
}

.sync-card-blue {
  border-left-color: #2c6ecb;
}

.sync-card-purple {
  border-left-color: #6b5cbe;
}

.sync-card-green {
  border-left-color: #008060;
}

.sync-card-orange {
  border-left-color: #b98900;
}

.sync-card-red {
  border-left-color: #d72c0d;
}

.sync-toolbar {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}

.sync-tabs {
  display: flex;
  gap: 6px;
}

.sync-tabs button {
  min-height: 36px;
  border: 1px solid #d2d5d9;
  border-radius: 8px;
  padding: 7px 14px;
  background: #fff;
  cursor: pointer;
}

.sync-tabs button.active {
  border-color: #303030;
  background: #303030;
  color: #fff;
}

.sync-search {
  width: min(320px, 40%);
  min-height: 36px;
  border: 1px solid #c9cccf;
  border-radius: 8px;
  padding: 7px 10px;
  background: #fff;
  outline: none;
}

.sync-search:focus {
  border-color: #2c6ecb;
  box-shadow: 0 0 0 2px #d8e7fb;
}

.sync-panel {
  overflow: hidden;
  border: 1px solid #e1e3e5;
  border-radius: 10px;
  background: #fff;
}

.sync-table-wrapper {
  overflow-x: auto;
}

.sync-table {
  width: 100%;
  min-width: 850px;
  border-collapse: collapse;
  font-size: 13px;
}

.sync-table th {
  padding: 11px 14px;
  border-bottom: 1px solid #e1e3e5;
  background: #fafbfb;
  color: #6d7175;
  text-align: left;
  font-size: 12px;
}

.sync-table td {
  padding: 12px 14px;
  border-bottom: 1px solid #f1f2f3;
  vertical-align: middle;
}

.sync-table tbody tr:last-child td {
  border-bottom: none;
}

.sync-table tbody tr:hover {
  background: #fafbfb;
}

.sync-table td small {
  display: block;
  margin-top: 3px;
  color: #8c9196;
  font-size: 12px;
}

.sync-table a {
  color: #2c6ecb;
  text-decoration: none;
}

.sync-table a:hover {
  text-decoration: underline;
}

.sync-product,
.sync-customer {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 180px;
}

.sync-product strong,
.sync-customer strong {
  display: block;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sync-image,
.sync-avatar {
  width: 42px;
  height: 42px;
  flex: none;
  border: 1px solid #e1e3e5;
  border-radius: 8px;
  object-fit: cover;
}

.sync-image-empty,
.sync-avatar-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  background: #f6f6f7;
  color: #8c9196;
  font-size: 11px;
}

.sync-avatar {
  border-radius: 50%;
}

.sync-badge {
  display: inline-block;
  padding: 4px 8px;
  border-radius: 999px;
  background: #f1f2f3;
  color: #505256;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.sync-badge-ok {
  background: #e7f5ee;
  color: #0b6e4f;
}

.sync-badge-warning {
  background: #fff3d6;
  color: #916a00;
}

.sync-badge-danger {
  background: #fdecea;
  color: #b3261e;
}

.sync-badge-neutral {
  background: #f1f2f3;
  color: #505256;
}

.sync-empty {
  height: 180px;
  text-align: center;
  color: #8c9196;
}

/* 顶部警告 / 保存反馈 */
.sync-warning {
  margin-bottom: 16px;
  padding: 12px 16px;
  border: 1px solid #f0c36d;
  border-left-width: 4px;
  border-radius: 8px;
  background: #fff8e6;
  color: #6b4e00;
  font-size: 13px;
  line-height: 1.7;
}

.sync-warning strong {
  display: block;
  margin-bottom: 6px;
}

.sync-warning ul {
  margin: 0;
  padding-left: 18px;
}

.sync-warning li {
  overflow-wrap: anywhere;
}

.sync-scopes {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 18px;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid #f0dcae;
  font-size: 12px;
}

.sync-scopes code {
  background: #fff2d0;
  border-radius: 4px;
  padding: 1px 5px;
  overflow-wrap: anywhere;
}

.sync-form-note {
  margin-bottom: 14px;
  padding: 9px 14px;
  border-radius: 8px;
  font-size: 13px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.sync-form-note.is-error {
  border: 1px solid #f3c1ba;
  background: #fdecea;
  color: #a4241a;
}

.sync-form-note.is-info {
  border: 1px solid #c9e7d9;
  background: #eef8f3;
  color: #0b6e4f;
}

/* 行内编辑 */
.sync-input {
  width: 110px;
  min-height: 32px;
  border: 1px solid #8c9196;
  border-radius: 6px;
  padding: 5px 8px;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  background: #fff;
  outline: none;
}

.sync-input:focus {
  border-color: #2c6ecb;
  box-shadow: 0 0 0 2px #d8e7fb;
}

.sync-input:disabled {
  background: #f1f2f3;
  color: #8c9196;
  cursor: not-allowed;
}

.sync-inventory-cell {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.sync-cell-hint {
  display: block;
  width: 100%;
  font-size: 11px;
  color: #8c9196;
  line-height: 1.4;
}

.sync-mini-btn-link {
  border-color: #2c6ecb;
  color: #2c6ecb;
  background: #fff;
}

.sync-mini-btn-link:hover:not(:disabled) {
  background: #eef4fd;
}

.sync-row-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
}

.sync-mini-btn {
  min-height: 30px;
  border: 1px solid #c9cccf;
  border-radius: 6px;
  padding: 5px 10px;
  background: #fff;
  color: #202223;
  font-size: 12px;
  font-weight: 550;
  cursor: pointer;
}

.sync-mini-btn:hover:not(:disabled) {
  background: #f6f6f7;
}

.sync-mini-btn-primary {
  border-color: #008060;
  background: #008060;
  color: #fff;
}

.sync-mini-btn-primary:hover:not(:disabled) {
  background: #006e52;
}

.sync-mini-btn:disabled {
  opacity: 0.5;
  cursor: wait;
}

@media (max-width: 760px) {
  .sync-dashboard {
    padding: 16px;
  }

  .sync-header {
    flex-direction: column;
  }

  .sync-actions {
    width: 100%;
  }

  .sync-toolbar {
    flex-direction: column;
  }

  .sync-tabs {
    width: 100%;
  }

  .sync-tabs button {
    flex: 1;
  }

  .sync-search {
    width: 100%;
  }
}
`;
