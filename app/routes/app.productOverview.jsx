import { useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";

const PRODUCTS_QUERY = `#graphql
  query ProductOverview {
    products(first: 10, sortKey: UPDATED_AT, reverse: true) {
      edges {
        node {
          id
          title
          handle
          status
          updatedAt
          totalInventory
          images(first: 1) {
            edges {
              node {
                url
              }
            }
          }
          variants(first: 50) {
            edges {
              node {
                id
                price
                inventoryQuantity
                inventoryItem {
                  id
                  tracked
                }
              }
            }
          }
        }
      }
    }
  }
`;

export async function loader({ request }) {
  const { admin } = await authenticate.admin(request);

  const response = await admin.graphql(PRODUCTS_QUERY);
  const body = await response.json();

  const products = body.data.products.edges.map(({ node }) => {
    const variants = node.variants.edges.map((edge) => edge.node);

    const pricedVariants = variants.filter((v) => v.price != null);

    const cheapest = pricedVariants.length
      ? pricedVariants.reduce((min, v) =>
          Number(v.price) < Number(min.price) ? v : min,
        )
      : null;

    return {
      id: node.id,
      title: node.title,
      handle: node.handle,
      status: node.status,
      updatedAt: node.updatedAt,
      totalInventory: node.totalInventory ?? 0,
      imageUrl: node.images.edges[0]?.node?.url ?? null,
      minPrice: cheapest ? Number(cheapest.price) : null,
      variantCount: variants.length,
    };
  });

  return {
    products,
  };
}

export default function ProductOverview() {
  const { products } = useLoaderData();

  return (
    <div className="productOverview">
      <style>{CSS}</style>
      <s-table paginate>
        <s-table-header-row>
          <s-table-header listSlot="primary">商品</s-table-header>
          <s-table-header listSlot="secondary">状态</s-table-header>
          <s-table-header listSlot="secondary">库存</s-table-header>
          <s-table-header listSlot="secondary">更新时间</s-table-header>
        </s-table-header-row>
        <s-table-body>
          {products.map((product) => (
            <s-table-row key={product.id}>
              <s-table-cell>
                <div className="product_info_box">
                  <div className="product_img">
                    <s-image 
                      src={product.imageUrl}
                      objectFit="cover"
                      loading="lazy"
                    ></s-image>
                  </div>
                  <div>
                    <div>{product.title}</div>
                    <div>{product.minPrice}</div>
                  </div>
                </div>
              </s-table-cell>
              <s-table-cell>
                <s-badge
                  tone={product.status === 'ACTIVE' ? 'success' : ''}
                >{product.status}</s-badge>
              </s-table-cell>
              <s-table-cell>{product.totalInventory}</s-table-cell>
              <s-table-cell>{product.updatedAt}</s-table-cell>
            </s-table-row>
          ))}
        </s-table-body>
      </s-table>
    </div>
  );
}

const CSS = `
  .productOverview{position:relative;}
  .product_info_box{display:flex;align-items: center;gap:5px;}
  .product_img{
    width:50px;
    height:50px;
  }
`