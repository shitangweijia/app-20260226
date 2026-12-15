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
    <s-table paginate>
      <s-table-header-row>
        <s-table-header listSlot="primary">Product</s-table-header>
        <s-table-header listSlot="secondary">Status</s-table-header>
      </s-table-header-row>
      <s-table-body>
        {products.map((product) => (
          <s-table-row key={product.id}>
            {product.title}
          </s-table-row>
        ))}
      </s-table-body>
    </s-table>
    // <table className="sync-table">
    //   <thead>
    //     <tr>
    //       <th>Product</th>
    //       <th>Status</th>
    //       <th>Inventory</th>
    //     </tr>
    //   </thead>

    //   <tbody>
    //     {products.map((product) => (
    //       <tr key={product.id}>
    //         <td>{product.title}</td>
    //         <td>{product.status}</td>
    //         <td>{product.totalInventory}</td>
    //       </tr>
    //     ))}
    //   </tbody>
    // </table>
  );
}