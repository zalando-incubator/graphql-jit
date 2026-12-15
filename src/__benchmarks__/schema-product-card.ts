import { buildSchema, GraphQLObjectType, parse } from "graphql";

export function schema() {
  const result = buildSchema(`
    type Query { productCard: ProductCard }
    type ProductCard { id: ID! title: String! merchandising: Merchandising }
    type Merchandising { catalog: Catalog presentation: Presentation }
    type Catalog {
      variants: [CardItem!]!
      recommendations: [CardItem!]!
      alternatives: [CardItem!]!
      sizes: [Label!]!
      colors: [Label!]!
      brands: [Label!]!
    }
    type Presentation {
      gallery: [CardItem!]!
      highlights: [CardItem!]!
      badges: [Label!]!
      categories: [Label!]!
    }
    type CardItem { id: ID! title: String! rank: Int! detail: Detail! }
    union Detail = Offer | Media
    type Offer { price: Int! currency: String! availability: String! }
    type Media { caption: String! asset: Asset! }
    type Asset { url: String! }
    type Label { code: ID! label: String! active: Boolean! }
  `);

  function cards(length: number) {
    return Array.from({ length }, (_, index) => ({
      id: `item-${index}`,
      title: `Item ${index}`,
      rank: index,
      detail:
        index % 3 === 0
          ? {
              __typename: "Media",
              caption: `Image ${index}`,
              asset: { url: `https://example.com/images/${index}` }
            }
          : {
              __typename: "Offer",
              price: 1000 + index * 100,
              currency: "EUR",
              available: index % 4 !== 0
            }
    }));
  }

  function labels(length: number) {
    return Array.from({ length }, (_, index) => ({
      code: `label-${index}`,
      label: `Label ${index}`,
      active: index % 4 !== 0
    }));
  }

  const catalog = {
    variants: cards(32),
    recommendations: cards(24),
    alternatives: cards(16),
    sizes: labels(12),
    colors: labels(14),
    brands: labels(10)
  };
  const presentation = {
    gallery: cards(48),
    highlights: cards(18),
    badges: labels(10),
    categories: labels(20)
  };
  const card = {
    id: "product-1",
    title: "Product",
    merchandising: { catalog }
  };

  result.getQueryType()!.getFields().productCard.resolve = () => card;
  (
    result.getType("Merchandising") as GraphQLObjectType
  ).getFields().presentation.resolve = async () => presentation;
  (
    result.getType("Catalog") as GraphQLObjectType
  ).getFields().recommendations.resolve = async () => catalog.recommendations;
  (result.getType("CardItem") as GraphQLObjectType).getFields().rank.resolve = (
    item
  ) => item.rank + 1;
  (
    result.getType("Offer") as GraphQLObjectType
  ).getFields().availability.resolve = (offer) =>
    offer.available ? "available" : "sold out";

  return result;
}

const cardSelection = `
  id title rank
  detail {
    __typename
    ... on Offer { price currency availability }
    ... on Media { caption asset { url } }
  }
`;

export const query = parse(`
  query ProductCard {
    productCard {
      id title
      merchandising {
        catalog {
          variants { ${cardSelection} }
          recommendations { ${cardSelection} }
          alternatives { ${cardSelection} }
          sizes { code label active }
          colors { code label active }
          brands { code label active }
        }
        presentation {
          gallery { ${cardSelection} }
          highlights { ${cardSelection} }
          badges { code label active }
          categories { code label active }
        }
      }
    }
  }
`);
