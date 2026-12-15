/* eslint-disable @typescript-eslint/ban-ts-comment */
/**
 * Based on https://github.com/graphql/graphql-js/blob/main/src/subscription/__tests__/subscribe-test.js
 * This test suite includes certain deviations from the original:
 * graphql-jit does not support the root resolver pattern that this test uses
 * so the part must be rewritten to include that root resolver in `subscribe` of
 * the GraphQLObject in the schema.
 */

import {
  ExecutionArgs,
  ExecutionResult,
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  parse,
  subscribe as graphqlSubscribe,
  versionInfo
} from "graphql";
import { compileQuery, isAsyncIterable, isCompiledQuery } from "../execution";

type Email = {
  from: string;
  subject: string;
  message: string;
  unread: boolean;
};

const EmailType = new GraphQLObjectType({
  name: "Email",
  fields: {
    from: { type: GraphQLString },
    subject: { type: GraphQLString },
    message: { type: GraphQLString },
    unread: { type: GraphQLBoolean }
  }
});

const InboxType = new GraphQLObjectType({
  name: "Inbox",
  fields: {
    total: {
      type: GraphQLInt,
      resolve: (inbox) => inbox.emails.length
    },
    unread: {
      type: GraphQLInt,
      resolve: (inbox) =>
        inbox.emails.filter((email: any) => email.unread).length
    },
    emails: { type: new GraphQLList(EmailType) }
  }
});

const EmailEventType = new GraphQLObjectType({
  name: "EmailEvent",
  fields: {
    email: { type: EmailType },
    inbox: { type: InboxType }
  }
});

async function subscribe({
  schema,
  document,
  operationName,
  rootValue,
  contextValue,
  variableValues
}: ExecutionArgs): Promise<
  AsyncIterableIterator<ExecutionResult> | ExecutionResult
> {
  const prepared = compileQuery(schema, document, operationName || "");
  if (!isCompiledQuery(prepared)) return prepared;
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  return prepared.subscribe!(rootValue, contextValue, variableValues);
}

function createSubscription(pubsub: SimplePubSub<Email>) {
  const document = parse(`
    subscription ($priority: Int = 0) {
      importantEmail(priority: $priority) {
        email {
          from
          subject
        }
        inbox {
          unread
          total
        }
      }
    }
  `);

  const emails = [
    {
      from: "joe@graphql.org",
      subject: "Hello",
      message: "Hello World",
      unread: false
    }
  ];

  const inbox = { emails };

  const QueryType = new GraphQLObjectType({
    name: "Query",
    fields: {
      inbox: { type: InboxType, resolve: () => emails }
    }
  });

  const emailSchema = new GraphQLSchema({
    query: QueryType,
    subscription: new GraphQLObjectType({
      name: "Subscription",
      fields: {
        importantEmail: {
          type: EmailEventType,
          args: {
            priority: { type: GraphQLInt }
          },
          // FIXME: we shouldn't use mapAsyncIterator here since it makes tests way more complex
          subscribe() {
            return pubsub.getSubscriber((newEmail) => {
              emails.push(newEmail);

              return {
                importantEmail: {
                  email: newEmail,
                  inbox
                }
              };
            });
          }
        }
      }
    })
  });

  return subscribe({ schema: emailSchema, document });
}

async function expectPromise(promise: Promise<any>) {
  let caughtError: any;

  try {
    await promise;
    throw new Error("promise should have thrown but did not");
  } catch (error) {
    caughtError = error;
  }

  return {
    toReject() {
      expect(caughtError).toBeInstanceOf(Error);
    },
    toRejectWith(message: string) {
      expect(caughtError).toBeInstanceOf(Error);
      expect(caughtError).toHaveProperty("message", message);
    }
  };
}

const DummyQueryType = new GraphQLObjectType({
  name: "Query",
  fields: {
    dummy: { type: GraphQLString }
  }
});

// Check all error cases when initializing the subscription.
describe("Subscription Initialization Phase", () => {
  describe("subscription arguments and event variables", () => {
    const color = new GraphQLEnumType({
      name: "Color",
      values: { RED: { value: 42 }, BLUE: { value: 7 } }
    });
    const parseValue = jest.fn((value: unknown) => ({ value }));
    const token = new GraphQLScalarType({
      name: "Token",
      parseValue,
      serialize: (value) => value
    });
    const source = jest.fn(async function* (_root, args, _context, info) {
      yield new Error("Event failed");
      yield { name: `${info.fieldName} as ${info.path.key}`, args };
    });
    const resolve = jest.fn(async (payload, args) => {
      if (payload instanceof Error) throw payload;
      return `${payload.name}: ${payload.args.color} → ${args.color}`;
    });
    const schema = new GraphQLSchema({
      query: DummyQueryType,
      subscription: new GraphQLObjectType({
        name: "Subscription",
        fields: {
          paint: {
            type: GraphQLString,
            args: {
              color: { type: new GraphQLNonNull(color) },
              finish: { type: GraphQLString, defaultValue: "matte" },
              details: {
                type: new GraphQLInputObjectType({
                  name: "PaintDetails",
                  fields: {
                    token: { type: token },
                    coats: { type: GraphQLInt }
                  }
                })
              }
            },
            subscribe: source,
            resolve
          }
        }
      })
    });

    it.each([
      [
        "renamed variables",
        `subscription ($shade: Color!, $key: Token!) {
          preview: paint(color: $shade, finish: "gloss", details: { token: $key, coats: 2 })
        }`,
        { shade: "RED", key: "secret" },
        {
          color: 42,
          finish: "gloss",
          details: { token: { value: "secret" }, coats: 2 }
        },
        1
      ],
      [
        "variable and schema defaults",
        `subscription ($shade: Color! = BLUE, $finish: String) {
          preview: paint(color: $shade, finish: $finish)
        }`,
        {},
        { color: 7, finish: "matte" },
        0
      ],
      [
        "enum literal and omitted schema-defaulted argument",
        `subscription { preview: paint(color: RED) }`,
        {},
        { color: 42, finish: "matte" },
        0
      ]
    ])(
      "matches graphql-js for %s",
      async (_name, operation, variableValues, fieldArgs, parses) => {
        const args = { schema, document: parse(operation), variableValues };
        async function readEvents(
          run: typeof subscribe | typeof graphqlSubscribe
        ) {
          parseValue.mockClear();
          source.mockClear();
          resolve.mockClear();
          const stream = await run(args);
          if (!isAsyncIterable(stream))
            throw new Error("Expected a subscription stream");
          expect(source).toHaveBeenCalledTimes(1);
          expect(source.mock.calls[0][1]).toEqual(fieldArgs);
          expect(parseValue).toHaveBeenCalledTimes(parses);
          const first = await stream.next();
          const second = await stream.next();
          // GraphQL.js before 17 coerces the variables again for each event.
          const reparses =
            run === graphqlSubscribe && versionInfo.major < 17 ? 2 : 0;
          expect(parseValue).toHaveBeenCalledTimes(parses * (1 + reparses));
          expect(resolve.mock.calls.map(([, args]) => args)).toEqual([
            fieldArgs,
            fieldArgs
          ]);
          expect(first).toMatchObject({
            done: false,
            value: {
              data: { preview: null },
              errors: [{ message: "Event failed", path: ["preview"] }]
            }
          });
          expect(second).toEqual({
            done: false,
            value: {
              data: {
                preview: `paint as preview: ${fieldArgs.color} → ${fieldArgs.color}`
              }
            }
          });
          expect(await stream.next()).toEqual({ done: true, value: undefined });
          return JSON.parse(JSON.stringify([first, second]));
        }
        const expected = await readEvents(graphqlSubscribe);
        expect(await readEvents(subscribe)).toEqual(expected);
      }
    );

    it.each([
      [
        "null variable",
        "subscription ($shade: Color) { preview: paint(color: $shade) }",
        { shade: null }
      ],
      [
        "missing variable",
        "subscription ($shade: Color) { preview: paint(color: $shade) }",
        {}
      ],
      ["invalid literal", "subscription { preview: paint(color: GREEN) }", {}],
      ["missing argument", "subscription { preview: paint }", {}]
    ])(
      "reports an argument coercion error for %s at subscribe time",
      async (_name, operation, variableValues) => {
        source.mockClear();
        const args = { schema, document: parse(operation), variableValues };
        const compiled = compileQuery(schema, args.document);
        if (!isCompiledQuery(compiled) || !compiled.subscribe) {
          throw new Error("Expected a compiled subscription");
        }
        const actual = await compiled.subscribe(
          undefined,
          undefined,
          variableValues
        );
        const expected = await graphqlSubscribe(args);
        expect(JSON.parse(JSON.stringify(actual))).toEqual(
          JSON.parse(JSON.stringify(expected))
        );
        expect(actual).toMatchObject({ errors: [{ path: ["preview"] }] });
        expect(source).not.toHaveBeenCalled();
      }
    );
  });

  describe("aliased subscription roots", () => {
    const schema = new GraphQLSchema({
      query: DummyQueryType,
      subscription: new GraphQLObjectType({
        name: "Subscription",
        fields: {
          foo: {
            type: GraphQLString,
            subscribe: async function* (_root, _args, _context, info) {
              yield { foo: `${info.fieldName} as ${info.path.key}` };
              yield new Error("Event failed");
            },
            resolve(payload) {
              if (payload instanceof Error) throw payload;
              return payload.foo;
            }
          },
          bar: {
            type: GraphQLString,
            subscribe() {
              throw new Error("Source failed");
            }
          }
        }
      })
    });
    const document = parse(`
      subscription Renamed { renamed: foo }
      subscription Colliding { bar: foo }
      subscription Failing { foo: bar }
    `);

    it.each([
      ["Renamed", "renamed"],
      ["Colliding", "bar"]
    ])(
      "delivers events for %s under the response key",
      async (operationName, key) => {
        const args = { schema, document, operationName };
        const actual = await subscribe(args);
        const expected = await graphqlSubscribe(args);
        if (!isAsyncIterable(actual) || !isAsyncIterable(expected)) {
          throw new Error("Expected subscription streams");
        }

        const first = await actual.next();
        expect(first).toEqual(await expected.next());
        expect(first).toEqual({
          done: false,
          value: { data: { [key]: `foo as ${key}` } }
        });

        const second = await actual.next();
        expect(JSON.parse(JSON.stringify(second))).toEqual(
          JSON.parse(JSON.stringify(await expected.next()))
        );
        expect(second).toMatchObject({
          done: false,
          value: {
            data: { [key]: null },
            errors: [{ message: "Event failed", path: [key] }]
          }
        });
        expect(await actual.next()).toEqual(await expected.next());
      }
    );

    it("reports source errors under the response key", async () => {
      const args = { schema, document, operationName: "Failing" };
      const actual = await subscribe(args);
      const expected = await graphqlSubscribe(args);

      expect(JSON.parse(JSON.stringify(actual))).toEqual(
        JSON.parse(JSON.stringify(expected))
      );
      expect(actual).toMatchObject({
        errors: [{ message: "Source failed", path: ["foo"] }]
      });
    });
  });

  it("accepts multiple subscription fields defined in schema", async () => {
    async function* fooGenerator() {
      yield { foo: "FooValue" };
    }

    const schema = new GraphQLSchema({
      query: DummyQueryType,
      subscription: new GraphQLObjectType({
        name: "Subscription",
        fields: {
          foo: { type: GraphQLString, subscribe: fooGenerator },
          bar: { type: GraphQLString }
        }
      })
    });

    const subscription = (await subscribe({
      schema,
      document: parse("subscription { foo }")
    })) as AsyncIterableIterator<ExecutionResult>;
    expect(isAsyncIterable(subscription)).toBeTruthy();

    expect(await subscription.next()).toEqual({
      done: false,
      value: { data: { foo: "FooValue" } }
    });

    // Close subscription
    await subscription.return?.();
  });

  it("accepts type definition with sync subscribe function", async () => {
    async function* fooGenerator() {
      yield { foo: "FooValue" };
    }

    const schema = new GraphQLSchema({
      query: DummyQueryType,
      subscription: new GraphQLObjectType({
        name: "Subscription",
        fields: {
          foo: {
            type: GraphQLString,
            subscribe: fooGenerator
          }
        }
      })
    });

    const subscription = (await subscribe({
      schema,
      document: parse("subscription { foo }")
    })) as AsyncIterableIterator<ExecutionResult>;
    expect(isAsyncIterable(subscription)).toBeTruthy();

    expect(await subscription.next()).toEqual({
      done: false,
      value: { data: { foo: "FooValue" } }
    });

    // Close subscription
    await subscription.return?.();
  });

  it("accepts type definition with async subscribe function", async () => {
    async function* fooGenerator() {
      yield { foo: "FooValue" };
    }

    const schema = new GraphQLSchema({
      query: DummyQueryType,
      subscription: new GraphQLObjectType({
        name: "Subscription",
        fields: {
          foo: {
            type: GraphQLString,
            async subscribe() {
              await resolveOnNextTick();
              return fooGenerator();
            }
          }
        }
      })
    });

    const subscription = (await subscribe({
      schema,
      document: parse("subscription { foo }")
    })) as AsyncIterableIterator<ExecutionResult>;
    expect(isAsyncIterable(subscription)).toBeTruthy();

    expect(await subscription.next()).toEqual({
      done: false,
      value: { data: { foo: "FooValue" } }
    });

    // Close subscription
    await subscription.return?.();
  });

  it("should only resolve the first field of invalid multi-field", async () => {
    async function* fooGenerator() {
      yield { foo: "FooValue" };
    }

    let didResolveFoo = false;
    let didResolveBar = false;

    const schema = new GraphQLSchema({
      query: DummyQueryType,
      subscription: new GraphQLObjectType({
        name: "Subscription",
        fields: {
          foo: {
            type: GraphQLString,
            subscribe() {
              didResolveFoo = true;
              return fooGenerator();
            }
          },
          bar: {
            type: GraphQLString,
            subscribe() {
              didResolveBar = true;
            }
          }
        }
      })
    });

    const subscription = (await subscribe({
      schema,
      document: parse("subscription { foo bar }")
    })) as AsyncIterableIterator<ExecutionResult>;
    expect(isAsyncIterable(subscription)).toBeTruthy();

    expect(didResolveFoo).toBe(true);
    expect(didResolveBar).toBe(false);

    expect(await subscription.next()).toHaveProperty("done", false);

    // Close subscription
    await subscription.return?.();
  });

  it("throws an error if some of required arguments are missing", async () => {
    const document = parse("subscription { foo }");
    const schema = new GraphQLSchema({
      query: DummyQueryType,
      subscription: new GraphQLObjectType({
        name: "Subscription",
        fields: {
          foo: { type: GraphQLString }
        }
      })
    });

    // @ts-ignore
    (await expectPromise(subscribe({ schema: null, document }))).toRejectWith(
      "Expected null to be a GraphQL schema."
    );

    // @ts-ignore
    (await expectPromise(subscribe({ document }))).toRejectWith(
      "Expected undefined to be a GraphQL schema."
    );

    // @ts-ignore
    (await expectPromise(subscribe({ schema, document: null }))).toRejectWith(
      "Must provide document."
    );

    // @ts-ignore
    (await expectPromise(subscribe({ schema }))).toRejectWith(
      "Must provide document."
    );
  });

  it("resolves to an error for unknown subscription field", async () => {
    const schema = new GraphQLSchema({
      query: DummyQueryType,
      subscription: new GraphQLObjectType({
        name: "Subscription",
        fields: {
          foo: { type: GraphQLString }
        }
      })
    });
    const document = parse("subscription { unknownField }");

    const result = await subscribe({ schema, document });
    expect(result).toMatchObject({
      errors: [
        {
          message: 'The subscription field "unknownField" is not defined.',
          locations: [{ line: 1, column: 16 }]
        }
      ]
    });
  });

  it("should pass through unexpected errors thrown in subscribe", async () => {
    const schema = new GraphQLSchema({
      query: DummyQueryType,
      subscription: new GraphQLObjectType({
        name: "Subscription",
        fields: {
          foo: { type: GraphQLString }
        }
      })
    });

    // @ts-ignore
    (await expectPromise(subscribe({ schema, document: {} }))).toReject();
  });

  it("throws an error if subscribe does not return an iterator", async () => {
    const schema = new GraphQLSchema({
      query: DummyQueryType,
      subscription: new GraphQLObjectType({
        name: "Subscription",
        fields: {
          foo: {
            type: GraphQLString,
            subscribe: () => "test"
          }
        }
      })
    });

    const document = parse("subscription { foo }");

    (await expectPromise(subscribe({ schema, document }))).toRejectWith(
      'Subscription field must return Async Iterable. Received: "test".'
    );
  });

  it("treats a root __typename like a field without an iterator", async () => {
    const schema = new GraphQLSchema({
      query: DummyQueryType,
      subscription: new GraphQLObjectType({
        name: "Subscription",
        fields: { foo: { type: GraphQLString } }
      })
    });

    const document = parse("subscription { __typename }");

    (await expectPromise(subscribe({ schema, document }))).toRejectWith(
      "Subscription field must return Async Iterable. Received: undefined."
    );
  });

  it("resolves to an error for subscription resolver errors", async () => {
    async function subscribeWithFn(subscribeFn: () => any) {
      const schema = new GraphQLSchema({
        query: DummyQueryType,
        subscription: new GraphQLObjectType({
          name: "Subscription",
          fields: {
            foo: { type: GraphQLString, subscribe: subscribeFn }
          }
        })
      });
      const document = parse("subscription { foo }");
      const result = await subscribe({ schema, document });

      return result;
    }

    const expectedResult = {
      errors: [
        {
          message: "test error",
          locations: [{ line: 1, column: 16 }],
          path: ["foo"]
        }
      ]
    };

    expect(
      // Returning an error
      await subscribeWithFn(() => new Error("test error"))
    ).toMatchObject(expectedResult);

    expect(
      // Throwing an error
      await subscribeWithFn(() => {
        throw new Error("test error");
      })
    ).toMatchObject(expectedResult);

    expect(
      // Resolving to an error
      await subscribeWithFn(() => Promise.resolve(new Error("test error")))
    ).toMatchObject(expectedResult);

    expect(
      // Rejecting with an error
      await subscribeWithFn(() => Promise.reject(new Error("test error")))
    ).toMatchObject(expectedResult);
  });

  it("resolves to an error if variables were wrong type", async () => {
    const schema = new GraphQLSchema({
      query: DummyQueryType,
      subscription: new GraphQLObjectType({
        name: "Subscription",
        fields: {
          foo: {
            type: GraphQLString,
            args: { arg: { type: GraphQLInt } }
          }
        }
      })
    });

    const variableValues = { arg: "meow" };
    const document = parse(`
      subscription ($arg: Int) {
        foo(arg: $arg)
      }
    `);

    // If we receive variables that cannot be coerced correctly, subscribe() will
    // resolve to an ExecutionResult that contains an informative error description.
    const args = { schema, document, variableValues };
    const result = await subscribe(args);
    expect(JSON.parse(JSON.stringify(result))).toEqual(
      JSON.parse(JSON.stringify(await graphqlSubscribe(args)))
    );
  });
});

// Once a subscription returns a valid AsyncIterator, it can still yield errors.
describe("Subscription Publish Phase", () => {
  it("produces a payload for multiple subscribe in same subscription", async () => {
    const pubsub = new SimplePubSub();

    const subscription = (await createSubscription(
      pubsub
    )) as AsyncIterableIterator<ExecutionResult>;
    expect(isAsyncIterable(subscription)).toBeTruthy();

    const secondSubscription = (await createSubscription(
      pubsub
    )) as AsyncIterableIterator<ExecutionResult>;
    expect(isAsyncIterable(secondSubscription)).toBeTruthy();

    const payload1 = subscription.next();
    const payload2 = secondSubscription.next();

    expect(
      pubsub.emit({
        from: "yuzhi@graphql.org",
        subject: "Alright",
        message: "Tests are good",
        unread: true
      })
    ).toBe(true);

    const expectedPayload = {
      done: false,
      value: {
        data: {
          importantEmail: {
            email: {
              from: "yuzhi@graphql.org",
              subject: "Alright"
            },
            inbox: {
              unread: 1,
              total: 2
            }
          }
        }
      }
    };

    expect(await payload1).toEqual(expectedPayload);
    expect(await payload2).toEqual(expectedPayload);
  });

  it("produces a payload per subscription event", async () => {
    const pubsub = new SimplePubSub();
    const subscription = (await createSubscription(
      pubsub
    )) as AsyncIterableIterator<ExecutionResult>;
    expect(isAsyncIterable(subscription)).toBeTruthy();

    // Wait for the next subscription payload.
    const payload = subscription.next();

    // A new email arrives!
    expect(
      pubsub.emit({
        from: "yuzhi@graphql.org",
        subject: "Alright",
        message: "Tests are good",
        unread: true
      })
    ).toBe(true);

    // The previously waited on payload now has a value.
    expect(await payload).toEqual({
      done: false,
      value: {
        data: {
          importantEmail: {
            email: {
              from: "yuzhi@graphql.org",
              subject: "Alright"
            },
            inbox: {
              unread: 1,
              total: 2
            }
          }
        }
      }
    });

    // Another new email arrives, before subscription.next() is called.
    expect(
      pubsub.emit({
        from: "hyo@graphql.org",
        subject: "Tools",
        message: "I <3 making things",
        unread: true
      })
    ).toBe(true);

    // The next waited on payload will have a value.
    expect(await subscription.next()).toEqual({
      done: false,
      value: {
        data: {
          importantEmail: {
            email: {
              from: "hyo@graphql.org",
              subject: "Tools"
            },
            inbox: {
              unread: 2,
              total: 3
            }
          }
        }
      }
    });

    // The client decides to disconnect.
    expect(await subscription.return?.()).toEqual({
      done: true,
      value: undefined
    });

    // Which may result in disconnecting upstream services as well.
    expect(
      pubsub.emit({
        from: "adam@graphql.org",
        subject: "Important",
        message: "Read me please",
        unread: true
      })
    ).toBe(false); // No more listeners.

    // Awaiting a subscription after closing it results in completed results.
    expect(await subscription.next()).toEqual({
      done: true,
      value: undefined
    });
  });

  it("produces a payload when there are multiple events", async () => {
    const pubsub = new SimplePubSub();
    const subscription = (await createSubscription(
      pubsub
    )) as AsyncIterableIterator<ExecutionResult>;
    expect(isAsyncIterable(subscription)).toBeTruthy();

    let payload = subscription.next();

    // A new email arrives!
    expect(
      pubsub.emit({
        from: "yuzhi@graphql.org",
        subject: "Alright",
        message: "Tests are good",
        unread: true
      })
    ).toBe(true);

    expect(await payload).toEqual({
      done: false,
      value: {
        data: {
          importantEmail: {
            email: {
              from: "yuzhi@graphql.org",
              subject: "Alright"
            },
            inbox: {
              unread: 1,
              total: 2
            }
          }
        }
      }
    });

    payload = subscription.next();

    // A new email arrives!
    expect(
      pubsub.emit({
        from: "yuzhi@graphql.org",
        subject: "Alright 2",
        message: "Tests are good 2",
        unread: true
      })
    ).toBe(true);

    expect(await payload).toEqual({
      done: false,
      value: {
        data: {
          importantEmail: {
            email: {
              from: "yuzhi@graphql.org",
              subject: "Alright 2"
            },
            inbox: {
              unread: 2,
              total: 3
            }
          }
        }
      }
    });
  });

  it("should not trigger when subscription is already done", async () => {
    const pubsub = new SimplePubSub();
    const subscription = (await createSubscription(
      pubsub
    )) as AsyncIterableIterator<ExecutionResult>;
    expect(isAsyncIterable(subscription)).toBeTruthy();

    let payload = subscription.next();

    // A new email arrives!
    expect(
      pubsub.emit({
        from: "yuzhi@graphql.org",
        subject: "Alright",
        message: "Tests are good",
        unread: true
      })
    ).toBe(true);

    expect(await payload).toEqual({
      done: false,
      value: {
        data: {
          importantEmail: {
            email: {
              from: "yuzhi@graphql.org",
              subject: "Alright"
            },
            inbox: {
              unread: 1,
              total: 2
            }
          }
        }
      }
    });

    payload = subscription.next();
    await subscription.return?.();

    // A new email arrives!
    expect(
      pubsub.emit({
        from: "yuzhi@graphql.org",
        subject: "Alright 2",
        message: "Tests are good 2",
        unread: true
      })
    ).toBe(false);

    expect(await payload).toEqual({
      done: true,
      value: undefined
    });
  });

  it("should not trigger when subscription is thrown", async () => {
    const pubsub = new SimplePubSub();
    const subscription = (await createSubscription(
      pubsub
    )) as AsyncIterableIterator<ExecutionResult>;
    expect(isAsyncIterable(subscription)).toBeTruthy();

    let payload = subscription.next();

    // A new email arrives!
    expect(
      pubsub.emit({
        from: "yuzhi@graphql.org",
        subject: "Alright",
        message: "Tests are good",
        unread: true
      })
    ).toBe(true);

    expect(await payload).toEqual({
      done: false,
      value: {
        data: {
          importantEmail: {
            email: {
              from: "yuzhi@graphql.org",
              subject: "Alright"
            },
            inbox: {
              unread: 1,
              total: 2
            }
          }
        }
      }
    });

    payload = subscription.next();

    // Throw error
    let caughtError;
    try {
      await subscription.throw?.("ouch");
    } catch (e) {
      caughtError = e;
    }
    expect(caughtError).toBe("ouch");

    expect(await payload).toEqual({
      done: true,
      value: undefined
    });
  });

  it("closes a source without a throw method when the subscription is thrown", async () => {
    const close = jest.fn(async () => ({ done: true, value: undefined }));
    const schema = new GraphQLSchema({
      query: DummyQueryType,
      subscription: new GraphQLObjectType({
        name: "Subscription",
        fields: {
          message: {
            type: GraphQLString,
            subscribe: () => ({
              [Symbol.asyncIterator]: () => ({
                next: async () => ({
                  done: false,
                  value: { message: "Hello" }
                }),
                return: close
              })
            })
          }
        }
      })
    });
    const stream = await subscribe({
      schema,
      document: parse("subscription { message }")
    });
    if (!isAsyncIterable(stream) || !stream.throw) {
      throw new Error("Expected a subscription stream with throw");
    }
    const error = new Error("Stop");
    await expect(stream.throw(error)).rejects.toBe(error);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("event order is correct for multiple publishes", async () => {
    const pubsub = new SimplePubSub();
    const subscription = (await createSubscription(
      pubsub
    )) as AsyncIterableIterator<ExecutionResult>;
    expect(isAsyncIterable(subscription)).toBeTruthy();

    let payload = subscription.next();

    // A new email arrives!
    expect(
      pubsub.emit({
        from: "yuzhi@graphql.org",
        subject: "Message",
        message: "Tests are good",
        unread: true
      })
    ).toBe(true);

    // A new email arrives!
    expect(
      pubsub.emit({
        from: "yuzhi@graphql.org",
        subject: "Message 2",
        message: "Tests are good 2",
        unread: true
      })
    ).toBe(true);

    expect(await payload).toEqual({
      done: false,
      value: {
        data: {
          importantEmail: {
            email: {
              from: "yuzhi@graphql.org",
              subject: "Message"
            },
            inbox: {
              unread: 2,
              total: 3
            }
          }
        }
      }
    });

    payload = subscription.next();

    expect(await payload).toEqual({
      done: false,
      value: {
        data: {
          importantEmail: {
            email: {
              from: "yuzhi@graphql.org",
              subject: "Message 2"
            },
            inbox: {
              unread: 2,
              total: 3
            }
          }
        }
      }
    });
  });

  it("should handle error during execution of source event", async () => {
    async function* generateMessages() {
      yield "Hello";
      yield "Goodbye";
      yield "Bonjour";
    }

    const schema = new GraphQLSchema({
      query: DummyQueryType,
      subscription: new GraphQLObjectType({
        name: "Subscription",
        fields: {
          newMessage: {
            type: GraphQLString,
            subscribe: generateMessages,
            resolve(message) {
              if (message === "Goodbye") {
                throw new Error("Never leave.");
              }
              return message;
            }
          }
        }
      })
    });

    const document = parse("subscription { newMessage }");
    const subscription = (await subscribe({
      schema,
      document
    })) as AsyncIterableIterator<ExecutionResult>;
    expect(isAsyncIterable(subscription)).toBeTruthy();

    expect(await subscription.next()).toEqual({
      done: false,
      value: {
        data: { newMessage: "Hello" }
      }
    });

    // An error in execution is presented as such.
    expect(await subscription.next()).toMatchObject({
      done: false,
      value: {
        data: { newMessage: null },
        errors: [
          {
            message: "Never leave.",
            locations: [{ line: 1, column: 16 }],
            path: ["newMessage"]
          }
        ]
      }
    });

    // However that does not close the response event stream.
    // Subsequent events are still executed.
    expect(await subscription.next()).toEqual({
      done: false,
      value: {
        data: { newMessage: "Bonjour" }
      }
    });
  });

  it("should pass through error thrown in source event stream", async () => {
    async function* generateMessages() {
      yield "Hello";
      throw new Error("test error");
    }

    const schema = new GraphQLSchema({
      query: DummyQueryType,
      subscription: new GraphQLObjectType({
        name: "Subscription",
        fields: {
          newMessage: {
            type: GraphQLString,
            resolve: (message) => message,
            subscribe: generateMessages
          }
        }
      })
    });

    const document = parse("subscription { newMessage }");
    const subscription = (await subscribe({
      schema,
      document
    })) as AsyncIterableIterator<ExecutionResult>;
    expect(isAsyncIterable(subscription)).toBeTruthy();

    expect(await subscription.next()).toEqual({
      done: false,
      value: {
        data: { newMessage: "Hello" }
      }
    });

    (await expectPromise(subscription.next())).toRejectWith("test error");

    expect(await subscription.next()).toEqual({
      done: true,
      value: undefined
    });
  });
});

class SimplePubSub<T = any> {
  _subscribers: Set<(value: T) => void>;

  constructor() {
    this._subscribers = new Set();
  }

  emit(event: T): boolean {
    for (const subscriber of this._subscribers) {
      subscriber(event);
    }
    return this._subscribers.size > 0;
  }

  getSubscriber<R>(transform: (value: T) => R): AsyncGenerator<R, void, void> {
    const pullQueue: Array<(result: IteratorResult<R, void>) => void> = [];
    const pushQueue: any[] = [];
    let listening = true;
    this._subscribers.add(pushValue);

    const emptyQueue = () => {
      listening = false;
      this._subscribers.delete(pushValue);
      for (const resolve of pullQueue) {
        resolve({ value: undefined, done: true });
      }
      pullQueue.length = 0;
      pushQueue.length = 0;
    };

    return {
      next() {
        if (!listening) {
          return Promise.resolve({ value: undefined, done: true });
        }

        if (pushQueue.length > 0) {
          return Promise.resolve({ value: pushQueue.shift(), done: false });
        }
        return new Promise((resolve) => pullQueue.push(resolve));
      },
      return(): Promise<IteratorResult<R, void>> {
        emptyQueue();
        return Promise.resolve({ value: undefined, done: true });
      },
      throw(error: any) {
        emptyQueue();
        return Promise.reject(error);
      },
      [Symbol.asyncIterator]() {
        return this;
      }
    };

    function pushValue(event: T): void {
      const value: R = transform(event);
      if (pullQueue.length > 0) {
        pullQueue.shift()?.({ value, done: false });
      } else {
        pushQueue.push(value);
      }
    }
  }
}

function resolveOnNextTick(): Promise<void> {
  return Promise.resolve(undefined);
}
