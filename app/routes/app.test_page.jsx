/**
 * 商品体检看板 · Shopify App（React Router v7 官方模板）
 *
 * 目标路径：app/routes/app.test_page.jsx（纯 JSX 版，无任何 TS 语法）
 * 需要权限：read_products（你当前已 auto-granted）
 * 依赖：仅用模板自带的 react-router + ../shopify.server，
 *      不依赖 @shopify/polaris 或 Polaris web components 的版本，任何模板都能跑。
 *      本文件为 .jsx，已去掉全部 TypeScript 语法（import type / 类型注解 / as 断言 / 泛型）。
 *
 * 想换路由：把本文件改名为 app/routes/app.health.jsx，
 * 路由即为 /app/health，再到 app/routes/app.tsx 的导航里加一个入口。
 */
import { useMemo, useState } from "react";
import { Link, useLoaderData, useNavigation } from "react-router";
import { authenticate } from "../shopify.server";

/* ------------------------------------------------------------------ *
 * 1. GraphQL：只取体检真正需要的字段（成本制限流，别多拿）
 * ------------------------------------------------------------------ */
const PAGE_SIZE = 10;

const PRODUCTS_QUERY = `#graphql
  query ProductHealthCheck($first: Int!, $after: String) {
    products(
      first: $first
      after: $after
      sortKey: UPDATED_AT
      reverse: true
    ) {
      edges {
        node {
          id
          title
          handle
          status
          vendor
          productType
          descriptionHtml
          totalInventory
          updatedAt
          images(first: 1) { edges { node { url } } }
          variants(first: 10) {
            edges {
              node {
                id
                title
                price
                sku
                inventoryQuantity
                inventoryItem { tracked }
              }
            }
          }
        }
      }
      pageInfo {
        hasNextPage
        hasPreviousPage
        startCursor
        endCursor
      }
    }
  }
`;

/* ------------------------------------------------------------------ *
 * 2. 体检规则：集中在这里，加规则只改这一处
 * ------------------------------------------------------------------ */
const RULES = [
  { key: "NO_IMAGE", label: "缺主图", level: "error" },
  { key: "EMPTY_DESC", label: "描述为空/过短", level: "warn" },
  { key: "ZERO_PRICE", label: "变体价格为 0", level: "error" },
  { key: "MISSING_SKU", label: "变体缺 SKU", level: "warn" },
  { key: "NO_INVENTORY", label: "可售库存为 0", level: "warn" },
  { key: "NOT_ACTIVE", label: "未上架", level: "error" },
];

function plainText(html) {
  return (html ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function diagnose(product) {
  const issues = [];
  const variants = product.variants.edges.map((edge) => edge.node);

  if (!product.images.edges[0]?.node?.url) {
    issues.push({ key: "NO_IMAGE", label: "缺主图", level: "error" });
  }

  if (plainText(product.descriptionHtml).length < 20) {
    issues.push({ key: "EMPTY_DESC", label: "描述为空/过短", level: "warn" });
  }

  // 价格挂在 variant 上，不在 product 上；只要有一个变体是 0 就算问题
  if (variants.some((v) => Number(v.price || 0) <= 0)) {
    issues.push({ key: "ZERO_PRICE", label: "变体价格为 0", level: "error" });
  }

  if (variants.some((v) => !v.sku || v.sku.trim() === "")) {
    issues.push({ key: "MISSING_SKU", label: "变体缺 SKU", level: "warn" });
  }

  // 只在「确实跟踪库存」时才报 0，避免把不跟踪库存的商品误判
  const tracked = variants.some((v) => v.inventoryItem?.tracked === true);
  if (tracked && (product.totalInventory ?? 0) <= 0) {
    issues.push({ key: "NO_INVENTORY", label: "可售库存为 0", level: "warn" });
  }

  if (product.status !== "ACTIVE") {
    issues.push({
      key: "NOT_ACTIVE",
      label: `状态 ${product.status}`,
      level: "error",
    });
  }

  return issues;
}

/* ------------------------------------------------------------------ *
 * 3. Loader：鉴权 → 查询 → 诊断 → 汇总
 *    authenticate.admin() 已经处理了 App Bridge ID token / token exchange / session，
 *    拿到的 admin.graphql() 是已鉴权客户端，永远不要自己拼 access token。
 * ------------------------------------------------------------------ */
export async function loader({ request }) {
  const auth = await authenticate.admin(request);
  const admin = auth.admin;
  const url = new URL(request.url);

  // shop 用于拼「在 Shopify 后台打开」链接；兼容不同模板版本的返回结构
  const shop =
    auth.session?.shop ??
    url.searchParams.get("shop") ??
    "";

  // stack 记录「到达每一页所用的 after 游标」，用于上一页/下一页
  const rawStack = url.searchParams.get("stack") ?? "";
  const stack = rawStack ? rawStack.split(",").filter(Boolean) : [];
  const after = stack.length ? stack[stack.length - 1] : null;

  const response = await admin.graphql(PRODUCTS_QUERY, {
    variables: { first: PAGE_SIZE, after },
  });
  const body = await response.json();

  if (body.errors?.length) {
    throw new Error(
      `Admin GraphQL 报错：${body.errors.map((e) => e.message).join(" / ")}`,
    );
  }
  const connection = body.data?.products;
  if (!connection) {
    throw new Error("Admin API 未返回 products，请确认 read_products 已授权");
  }

  const rows = connection.edges.map(({ node }) => {
    const variants = node.variants.edges.map((edge) => edge.node);
    const prices = variants
      .map((v) => Number(v.price || 0))
      .filter((n) => !Number.isNaN(n));

    return {
      id: node.id,
      numericId: node.id.split("/").pop() ?? "",
      title: node.title,
      handle: node.handle,
      status: node.status,
      imageUrl: node.images.edges[0]?.node?.url ?? null,
      minPrice: prices.length ? Math.min(...prices) : null,
      maxPrice: prices.length ? Math.max(...prices) : null,
      inventory: node.totalInventory ?? 0,
      variantCount: variants.length,
      updatedAt: node.updatedAt,
      issues: diagnose(node),
    };
  });

  const summary = {
    total: rows.length,
    healthy: rows.filter((r) => r.issues.length === 0).length,
    problematic: rows.filter((r) => r.issues.length > 0).length,
    issueTotal: rows.reduce((sum, r) => sum + r.issues.length, 0),
    byRule: RULES.map((rule) => ({
      ...rule,
      count: rows.filter((r) => r.issues.some((i) => i.key === rule.key)).length,
    })),
  };

  return {
    rows,
    summary,
    stack,
    hasNextPage: connection.pageInfo.hasNextPage,
    endCursor: connection.pageInfo.endCursor,
    shop,
    cost: body.extensions?.cost ?? null,
  };
}

/* ------------------------------------------------------------------ *
 * 4. 小工具
 * ------------------------------------------------------------------ */
function priceLabel(min, max) {
  if (min === null) return "—";
  if (min === 0) return <span className="hc-danger">0（异常）</span>;
  return min === max
    ? min.toFixed(2)
    : `${min.toFixed(2)} ~ ${max?.toFixed(2) ?? "?"}`;
}

/* ------------------------------------------------------------------ *
 * 5. 页面
 * ------------------------------------------------------------------ */
export default function ProductHealthDashboard() {
  const { rows, summary, stack, hasNextPage, endCursor, shop, cost } =
    useLoaderData();
  const navigation = useNavigation();
  const [filter, setFilter] = useState("all");

  const visible = useMemo(
    () =>
      filter === "all"
        ? rows
        : rows.filter((row) => row.issues.some((i) => i.key === filter)),
    [rows, filter],
  );

  const busy = navigation.state !== "idle";
  const nextStack = hasNextPage && endCursor ? [...stack, endCursor] : [];
  const prevStack = stack.slice(0, -1);
  const searchOf = (s) =>
    s.length ? `stack=${encodeURIComponent(s.join(","))}` : "";
  const storeSlug = shop.replace(/\.myshopify\.com$/, "");

  return (
    <div className="hc">
      <style>{CSS}</style>

      {/* 头部 */}
      <header className="hc-header">
        <div>
          <h1>商品体检看板</h1>
          <p className="hc-subtitle">
            扫描最近更新的 {PAGE_SIZE} 个商品，检查主图、描述、价格、SKU、库存与上架状态。
            纯只读，不会修改店铺数据。
          </p>
        </div>
        <div className="hc-meta">
          {cost?.requestedQueryCost != null && (
            <span>本次查询成本 {cost.requestedQueryCost} 点</span>
          )}
          <span>终端按 <kbd>g</kbd> 可打开 GraphiQL 直接试查询</span>
        </div>
      </header>

      {/* 汇总卡片 */}
      <section className="hc-cards">
        <Stat label="本页商品" value={summary.total} tone="neutral" />
        <Stat label="健康商品" value={summary.healthy} tone="ok" />
        <Stat label="有待修复" value={summary.problematic} tone="warn" />
        <Stat label="问题总数" value={summary.issueTotal} tone="error" />
      </section>

      {/* 规则筛选 */}
      <section className="hc-filters">
        <button
          type="button"
          className={`hc-chip ${filter === "all" ? "hc-chip-active" : ""}`}
          onClick={() => setFilter("all")}
        >
          全部 <b>{summary.total}</b>
        </button>
        {summary.byRule.map((rule) => (
          <button
            key={rule.key}
            type="button"
            className={`hc-chip hc-chip-${rule.level} ${
              filter === rule.key ? "hc-chip-active" : ""
            }`}
            onClick={() => setFilter(rule.key)}
          >
            {rule.label} <b>{rule.count}</b>
          </button>
        ))}
        <span className="hc-hint">
          {filter === "all" ? "点击规则可只看命中的商品" : `当前只看：${RULES.find((r) => r.key === filter)?.label}`}
        </span>
      </section>

      {/* 表格 */}
      <section className="hc-panel">
        {busy && <div className="hc-loading">正在读取商品…</div>}

        {rows.length === 0 ? (
          <div className="hc-empty">
            <div className="hc-empty-icon">📦</div>
            <h2>这个店铺还没有商品</h2>
            <p>
              去 Shopify 后台新建几个商品（例如用模板自带的 “Generate a product”），
              然后刷新本页即可看到体检结果。
            </p>
            <a
              className="hc-btn hc-btn-primary"
              href={`https://admin.shopify.com/store/${storeSlug}/products/new`}
              target="_blank"
              rel="noreferrer"
            >
              去后台新建商品 ↗
            </a>
          </div>
        ) : visible.length === 0 ? (
          <div className="hc-empty">
            <h2>本页没有命中「{RULES.find((r) => r.key === filter)?.label}」的商品 🎉</h2>
            <button className="hc-btn" type="button" onClick={() => setFilter("all")}>
              查看全部
            </button>
          </div>
        ) : (
          <div className="hc-scroll">
            <table className="hc-table">
              <thead>
                <tr>
                  <th>商品</th>
                  <th>状态</th>
                  <th>最低价</th>
                  <th>库存</th>
                  <th>变体</th>
                  <th>更新时间</th>
                  <th>体检结果</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {visible.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <div className="hc-product">
                        {row.imageUrl ? (
                          <img src={row.imageUrl} alt="" className="hc-thumb" />
                        ) : (
                          <div className="hc-thumb hc-thumb-empty">无图</div>
                        )}
                        <div>
                          <div className="hc-title">{row.title || "(无标题)"}</div>
                          <div className="hc-sub">/{row.handle}</div>
                        </div>
                      </div>
                    </td>
                    <td>
                      <span
                        className={`hc-badge ${
                          row.status === "ACTIVE" ? "hc-ok" : "hc-warn"
                        }`}
                      >
                        {row.status}
                      </span>
                    </td>
                    <td className="hc-num">{priceLabel(row.minPrice, row.maxPrice)}</td>
                    <td className="hc-num">{row.inventory}</td>
                    <td className="hc-num">{row.variantCount}</td>
                    <td className="hc-sub">
                      {new Date(row.updatedAt).toLocaleDateString("zh-CN")}
                    </td>
                    <td>
                      {row.issues.length === 0 ? (
                        <span className="hc-badge hc-ok">✓ 健康</span>
                      ) : (
                        <div className="hc-issues">
                          {row.issues.map((issue) => (
                            <span
                              key={issue.key}
                              className={`hc-issue hc-issue-${issue.level}`}
                            >
                              {issue.label}
                            </span>
                          ))}
                        </div>
                      )}
                    </td>
                    <td>
                      <a
                        className="hc-link"
                        href={`https://admin.shopify.com/store/${storeSlug}/products/${row.numericId}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        后台打开 ↗
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 分页 */}
      <footer className="hc-footer">
        <div className="hc-pager">
          {stack.length > 0 ? (
            <Link className="hc-btn" to={{ search: searchOf(prevStack) }}>
              ← 上一页
            </Link>
          ) : (
            <span className="hc-btn hc-btn-disabled">← 上一页</span>
          )}
          <span className="hc-pageinfo">第 {stack.length + 1} 页</span>
          {nextStack.length > 0 ? (
            <Link className="hc-btn" to={{ search: searchOf(nextStack) }}>
              下一页 →
            </Link>
          ) : (
            <span className="hc-btn hc-btn-disabled">下一页 →</span>
          )}
          {stack.length > 0 && (
            <Link className="hc-link" to={{ search: "" }}>
              回到第一页
            </Link>
          )}
        </div>
        <p className="hc-note">
          说明：按 updatedAt 倒序分页，每次只体检当前页的 {PAGE_SIZE} 个商品；
          库存规则仅对「已开启库存跟踪」的变体生效，避免误报。
          想做全店扫描，把 loader 里的查询放进 while 循环按 endCursor 翻页，或改用 bulkOperationRunQuery。
        </p>
      </footer>
    </div>
  );
}

function Stat({ label, value, tone }) {
  return (
    <div className={`hc-card hc-card-${tone}`}>
      <div className="hc-card-label">{label}</div>
      <div className="hc-card-value">{value}</div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * 6. 样式：全部内联，零依赖、不污染模板原有样式（统一 hc- 前缀）
 * ------------------------------------------------------------------ */
const CSS = `
.hc { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "WenQuanYi Micro Hei", sans-serif;
  color: #202223; padding: 20px 24px 40px; background: #f6f6f7; min-height: 100vh; box-sizing: border-box; }
.hc *, .hc *::before, .hc *::after { box-sizing: border-box; }
.hc-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; margin-bottom: 20px; }
.hc h1 { font-size: 22px; font-weight: 650; margin: 0 0 6px; letter-spacing: -.2px; }
.hc-subtitle { margin: 0; font-size: 13px; color: #6d7175; line-height: 1.6; max-width: 640px; }
.hc-meta { display: flex; flex-direction: column; gap: 6px; font-size: 12px; color: #8c9196; text-align: right; white-space: nowrap; }
.hc kbd { background: #e4e5e7; border-radius: 4px; padding: 1px 5px; font-size: 11px; }
.hc-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; margin-bottom: 18px; }
.hc-card { background: #fff; border: 1px solid #e1e3e5; border-radius: 10px; padding: 14px 16px; box-shadow: 0 1px 2px rgba(0,0,0,.04); }
.hc-card-label { font-size: 12px; color: #6d7175; margin-bottom: 6px; }
.hc-card-value { font-size: 28px; font-weight: 650; line-height: 1.1; }
.hc-card-ok .hc-card-value { color: #008060; }
.hc-card-warn .hc-card-value { color: #b98900; }
.hc-card-error .hc-card-value { color: #d72c0d; }
.hc-filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 14px; }
.hc-chip { border: 1px solid #d2d5d9; background: #fff; color: #202223; border-radius: 999px;
  padding: 6px 12px; font-size: 12px; cursor: pointer; line-height: 1.4; transition: .15s; }
.hc-chip:hover { border-color: #8c9196; }
.hc-chip b { margin-left: 4px; font-weight: 650; }
.hc-chip-active { background: #202223; color: #fff; border-color: #202223; }
.hc-chip-error.hc-chip-active { background: #d72c0d; border-color: #d72c0d; }
.hc-chip-warn.hc-chip-active { background: #b98900; border-color: #b98900; }
.hc-hint { font-size: 12px; color: #8c9196; margin-left: 4px; }
.hc-panel { position: relative; background: #fff; border: 1px solid #e1e3e5; border-radius: 10px;
  box-shadow: 0 1px 2px rgba(0,0,0,.04); overflow: hidden; }
.hc-loading { position: absolute; top: 0; left: 0; right: 0; padding: 6px 14px; font-size: 12px;
  color: #008060; background: #eef8f3; border-bottom: 1px solid #c9e7d9; z-index: 2; }
.hc-scroll { overflow-x: auto; }
.hc-table { width: 100%; border-collapse: collapse; font-size: 13px; min-width: 900px; }
.hc-table th { text-align: left; font-weight: 600; font-size: 12px; color: #6d7175;
  background: #fafbfb; padding: 10px 14px; border-bottom: 1px solid #e1e3e5; white-space: nowrap; }
.hc-table td { padding: 10px 14px; border-bottom: 1px solid #f0f1f2; vertical-align: middle; }
.hc-table tbody tr:last-child td { border-bottom: none; }
.hc-table tbody tr:hover { background: #fafbfb; }
.hc-product { display: flex; align-items: center; gap: 10px; min-width: 200px; }
.hc-thumb { width: 40px; height: 40px; border-radius: 6px; object-fit: cover; border: 1px solid #e1e3e5; flex: none; }
.hc-thumb-empty { display: flex; align-items: center; justify-content: center; background: #f6f6f7;
  color: #8c9196; font-size: 11px; }
.hc-title { font-weight: 600; max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hc-sub { font-size: 12px; color: #8c9196; }
.hc-num { font-variant-numeric: tabular-nums; white-space: nowrap; }
.hc-danger { color: #d72c0d; font-weight: 600; }
.hc-badge { display: inline-block; font-size: 11px; font-weight: 600; padding: 3px 8px; border-radius: 6px; white-space: nowrap; }
.hc-ok { background: #e7f5ee; color: #0b6e4f; }
.hc-warn { background: #fff3d6; color: #916a00; }
.hc-issues { display: flex; flex-wrap: wrap; gap: 4px; max-width: 260px; }
.hc-issue { font-size: 11px; padding: 3px 7px; border-radius: 5px; white-space: nowrap; }
.hc-issue-error { background: #fdecea; color: #b3261e; }
.hc-issue-warn { background: #fff4dd; color: #8a6100; }
.hc-link { color: #2c6ecb; text-decoration: none; font-size: 12px; white-space: nowrap; }
.hc-link:hover { text-decoration: underline; }
.hc-empty { padding: 56px 24px; text-align: center; }
.hc-empty-icon { font-size: 34px; margin-bottom: 8px; }
.hc-empty h2 { font-size: 16px; margin: 0 0 8px; font-weight: 600; }
.hc-empty p { font-size: 13px; color: #6d7175; margin: 0 auto 18px; max-width: 460px; line-height: 1.7; }
.hc-footer { margin-top: 16px; }
.hc-pager { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.hc-pageinfo { font-size: 12px; color: #6d7175; }
.hc-btn { display: inline-flex; align-items: center; justify-content: center; border: 1px solid #d2d5d9;
  background: #fff; color: #202223; border-radius: 8px; padding: 7px 13px; font-size: 12px;
  font-weight: 550; text-decoration: none; cursor: pointer; }
.hc-btn:hover { background: #f6f6f7; }
.hc-btn-primary { background: #008060; border-color: #008060; color: #fff; }
.hc-btn-primary:hover { background: #006e52; }
.hc-btn-disabled { opacity: .45; cursor: default; }
.hc-note { font-size: 12px; color: #8c9196; line-height: 1.7; margin: 14px 0 0; max-width: 820px; }
`;
