import {
  GraphQLInterfaceType,
  GraphQLInt,
  GraphQLList,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLUnionType,
  parse
} from "graphql";

interface Item {
  __typename: string;
  id: number;
  scores: number[][];
}

export function schema() {
  const scoresType = new GraphQLList(new GraphQLList(GraphQLInt));
  const Entry = new GraphQLInterfaceType({
    name: "Entry",
    fields: { id: { type: GraphQLInt }, scores: { type: scoresType } }
  });

  function entryType(name: string, offset: number) {
    return new GraphQLObjectType<Item>({
      name,
      interfaces: [Entry],
      fields: {
        id: { type: GraphQLInt, resolve: (item) => item.id + offset },
        scores: { type: scoresType, resolve: (item) => item.scores }
      }
    });
  }

  const Article = entryType("Article", 0);
  const Video = entryType("Video", 100);
  const entries: Item[] = Array.from({ length: 24 }, (_, id) => ({
    __typename: id % 2 === 0 ? Article.name : Video.name,
    id,
    scores: [
      [id, id + 1, id + 2],
      [id + 3, id + 4, id + 5]
    ]
  }));

  const Feed = new GraphQLObjectType({
    name: "Feed",
    fields: {
      entries: { type: new GraphQLList(Entry), resolve: () => entries }
    }
  });
  const FeedResult = new GraphQLUnionType({
    name: "FeedResult",
    types: [Feed]
  });

  return new GraphQLSchema({
    types: [Article, Video],
    query: new GraphQLObjectType({
      name: "Query",
      fields: {
        feed: { type: FeedResult, resolve: () => ({ __typename: Feed.name }) }
      }
    })
  });
}

// Nesting Entry under another abstract type makes the compiler emit Entry
// procedures. The aliases repeat the shape at different response paths.
export const query = parse(`
  {
    feed {
      ... on Feed {
        first: entries { ...entryFields }
        second: entries { ...entryFields }
      }
    }
  }

  fragment entryFields on Entry {
    __typename
    id
    scores
  }
`);
