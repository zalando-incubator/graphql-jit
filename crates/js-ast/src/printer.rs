use super::{
    ast::{ArrowBody, Case, Expr, Expression, Function, Property, Stmt},
    escape::quote,
};
use crate::{Binary, Name};

#[derive(Clone, Copy)]
enum Token<'a> {
    Text(&'a str),
    Name(Name),
    Node(Expr),
    MemberKey(&'a str),
    Logical(Expr, Binary),
    Args(&'a [Expr]),
    Property(&'a Property<'a>),
    Case(&'a Case),
    Statement(&'a Stmt),
    Block(&'a [Stmt]),
    CloseBlock,
}
use Token::*;

pub(super) fn print<'a>(
    expressions: &'a [Expression<'a>],
    body: &'a [Stmt],
    escaped: bool,
    pretty: bool,
) -> String {
    let mut printer = Printer {
        expressions,
        pending: Vec::new(),
        out: String::new(),
        escaped,
        pretty,
        indent: 0,
    };
    printer.statements(body);
    while let Some(token) = printer.pending.pop() {
        printer.write(token);
    }
    printer.out
}

struct Printer<'a> {
    expressions: &'a [Expression<'a>],
    pending: Vec<Token<'a>>,
    out: String,
    escaped: bool,
    pretty: bool,
    indent: usize,
}

impl<'a> Printer<'a> {
    /// Queue tokens in reading order; pop them in the traversal loop.
    fn emit<const N: usize>(&mut self, tokens: [Token<'a>; N]) {
        self.pending.extend(tokens.into_iter().rev());
    }

    fn write(&mut self, token: Token<'a>) {
        match token {
            Text(text) => self.out.push_str(text),
            Token::Name(name) => self.name(name),
            Node(expr) => self.expression(expr),
            MemberKey(key) => {
                self.out.push('.');
                self.out.push_str(key);
            }
            Logical(expr, op) => {
                // Flatten only the same operator, retaining evaluation order.
                if let Expression::Binary(inner, left, right) = self.expressions[expr.0 as usize]
                    && inner == op
                {
                    let spelling = if op == Binary::And { "&&" } else { "||" };
                    self.emit([Logical(left, op), Text(spelling), Logical(right, op)]);
                } else {
                    self.expression(expr);
                }
            }
            Args(args) => {
                self.out.push('(');
                self.list(args.iter().copied().map(Some), Text(")"));
            }
            Property(property) => match property {
                super::ast::Property::Shorthand(name) => self.out.push_str(name),
                super::ast::Property::Named(key, value) => {
                    self.out.push_str(key);
                    self.out.push(':');
                    self.expression(*value);
                }
                super::ast::Property::String(key, value) => {
                    quote(&mut self.out, key, self.escaped);
                    self.out.push(':');
                    self.expression(*value);
                }
                super::ast::Property::Computed(key, value) => {
                    self.out.push('[');
                    self.emit([Node(*key), Text("]:"), Node(*value)]);
                }
            },
            Case(case) => {
                if let Some(test) = case.test {
                    self.out.push_str("case ");
                    self.emit([Node(test), Text(":"), Block(&case.body)]);
                } else {
                    self.out.push_str("default:");
                    self.block(&case.body);
                }
            }
            Statement(stmt) => {
                self.indentation();
                self.statement(stmt);
            }
            Block(statements) => self.block(statements),
            CloseBlock => {
                if self.pretty {
                    self.indent -= 1;
                    self.indentation();
                }
                self.out.push('}');
            }
        }
    }

    fn name(&mut self, Name(prefix, index): Name) {
        self.out.push_str(prefix);
        if let Some(index) = index {
            self.out.push_str(itoa::Buffer::new().format(index));
        }
    }

    fn names(&mut self, names: &[Name]) {
        self.out.push('(');
        for (index, name) in names.iter().enumerate() {
            if index > 0 {
                self.out.push(',');
            }
            self.name(*name);
        }
        self.out.push(')');
    }

    fn function(&mut self, function: &'a Function) {
        self.out.push_str("function ");
        self.name(function.name);
        self.names(&function.parameters);
        self.block(&function.body);
    }

    fn indentation(&mut self) {
        for _ in 0..self.indent {
            self.out.push_str("  ");
        }
    }

    fn statements(&mut self, statements: &'a [Stmt]) {
        for statement in statements.iter().rev() {
            if self.pretty {
                self.pending.push(Text("\n"));
            }
            self.pending.push(Statement(statement));
        }
    }

    fn block(&mut self, statements: &'a [Stmt]) {
        if self.pretty {
            self.out.push(' ');
        }
        self.out.push('{');
        if statements.is_empty() {
            self.out.push('}');
        } else {
            if self.pretty {
                self.out.push('\n');
                self.indent += 1;
            }
            self.pending.push(CloseBlock);
            self.statements(statements);
        }
    }

    fn statement(&mut self, statement: &'a Stmt) {
        match statement {
            Stmt::UseStrict => self.out.push_str("\"use strict\";"),
            Stmt::Expr(expr) => {
                self.pending.push(Text(";"));
                self.expression(*expr);
            }
            Stmt::Return(expr) => {
                self.out.push_str("return ");
                self.pending.push(Text(";"));
                self.expression(*expr);
            }
            Stmt::Let(name, value) | Stmt::Const(name, value) => {
                self.out.push_str(if matches!(statement, Stmt::Let(..)) {
                    "let "
                } else {
                    "const "
                });
                self.name(*name);
                self.out.push('=');
                self.pending.push(Text(";"));
                self.expression(*value);
            }
            Stmt::If(test, yes, no) => {
                self.out.push_str("if(");
                if !no.is_empty() {
                    self.emit([Text(if self.pretty { " else" } else { "else" }), Block(no)]);
                }
                self.emit([Node(*test), Text(")"), Block(yes)]);
            }
            Stmt::ForOf(name, iterable, body) => {
                self.out.push_str("for(const ");
                self.name(*name);
                self.out.push_str(" of ");
                self.emit([Node(*iterable), Text(")"), Block(body)]);
            }
            Stmt::For(name, init, test, update, body) => {
                self.out.push_str("for(let ");
                self.name(*name);
                self.emit([
                    Text("="),
                    Node(*init),
                    Text(";"),
                    Node(*test),
                    Text(";"),
                    Node(*update),
                    Text(")"),
                    Block(body),
                ]);
            }
            Stmt::TryCatch(body, error, catch) => {
                self.out.push_str("try");
                self.emit([
                    Block(body),
                    Text(if self.pretty { " catch(" } else { "catch(" }),
                    Token::Name(*error),
                    Text(")"),
                    Block(catch),
                ]);
            }
            Stmt::Switch(value, cases) => {
                self.out.push_str("switch(");
                self.pending.push(Text("}"));
                self.pending.extend(cases.iter().rev().map(Case));
                self.emit([Node(*value), Text("){")]);
            }
            Stmt::Function(function) => self.function(function),
        }
    }

    fn list(
        &mut self,
        items: impl ExactSizeIterator<Item = Option<Expr>> + DoubleEndedIterator,
        end: Token<'a>,
    ) {
        self.pending.push(end);
        for (index, item) in items.enumerate().rev() {
            if let Some(item) = item {
                self.pending.push(Node(item));
            }
            if index > 0 {
                self.pending.push(Text(","));
            }
        }
    }

    fn expression(&mut self, mut expr: Expr) {
        // The leading operand is next in source order, so keep it in the
        // loop. Only its suffix needs a pending token.
        loop {
            match &self.expressions[expr.0 as usize] {
                Expression::Name(name) => self.name(*name),
                Expression::String(text) => quote(&mut self.out, text, self.escaped),
                Expression::Integer(value) => self.out.push_str(itoa::Buffer::new().format(*value)),
                Expression::Number(value) => {
                    if value.is_nan() {
                        self.out.push_str("NaN");
                    } else if *value == f64::INFINITY {
                        self.out.push_str("1e400");
                    } else if *value == f64::NEG_INFINITY {
                        self.out.push_str("-1e400");
                    } else {
                        self.out.push_str(zmij::Buffer::new().format_finite(*value));
                    }
                }
                Expression::Boolean(value) => {
                    self.out.push_str(if *value { "true" } else { "false" })
                }
                Expression::Null => self.out.push_str("null"),
                Expression::Undefined => self.out.push_str("void 0"),
                Expression::Member(object, key) => {
                    self.pending.push(MemberKey(key));
                    expr = *object;
                    continue;
                }
                Expression::Index(object, key) => {
                    self.emit([Text("["), Node(*key), Text("]")]);
                    expr = *object;
                    continue;
                }
                Expression::Call(callee, args) => {
                    self.pending.push(Args(args));
                    expr = *callee;
                    continue;
                }
                Expression::Construct(name, args) => {
                    self.out.push_str("new ");
                    self.name(*name);
                    self.pending.push(Args(args));
                }
                Expression::Array(items) => {
                    self.out.push('[');
                    let end = if matches!(items.last(), Some(None)) {
                        ",]"
                    } else {
                        "]"
                    };
                    self.list(items.iter().copied(), Text(end));
                }
                Expression::Object(properties) => {
                    self.out.push('{');
                    self.pending.push(Text("}"));
                    for (index, property) in properties.iter().enumerate().rev() {
                        self.pending.push(Property(property));
                        if index > 0 {
                            self.pending.push(Text(","));
                        }
                    }
                }
                Expression::Conditional(test, yes, no) => {
                    self.out.push('(');
                    self.emit([
                        Node(*test),
                        Text("?"),
                        Node(*yes),
                        Text(":"),
                        Node(*no),
                        Text(")"),
                    ]);
                }
                Expression::Binary(op, left, right) => {
                    let spelling = match op {
                        Binary::Add => "+",
                        Binary::Equal => "==",
                        Binary::StrictEqual => "===",
                        Binary::StrictNotEqual => "!==",
                        Binary::InstanceOf => " instanceof ",
                        Binary::Less => "<",
                        Binary::Greater => ">",
                        Binary::GreaterEqual => ">=",
                        Binary::And | Binary::Or => {
                            self.out.push('(');
                            self.emit([Logical(expr, *op), Text(")")]);
                            return;
                        }
                    };
                    self.out.push('(');
                    self.emit([Text(spelling), Node(*right), Text(")")]);
                    expr = *left;
                    continue;
                }
                Expression::Not(expr) => {
                    self.out.push_str("(!");
                    self.emit([Node(*expr), Text(")")]);
                }
                Expression::Typeof(expr) => {
                    self.out.push_str("(typeof ");
                    self.emit([Node(*expr), Text(")")]);
                }
                Expression::PostIncrement(expr) => {
                    self.out.push('(');
                    self.emit([Node(*expr), Text("++)")]);
                }
                Expression::Assign(left, right) => self.infix(*left, "=", *right),
                Expression::Sequence(left, right) => self.infix(*left, ",", *right),
                Expression::Arrow(parameters, body) => {
                    self.out.push('(');
                    self.names(parameters);
                    self.out.push_str("=>");
                    match body {
                        ArrowBody::Expression(expr) => {
                            self.out.push('(');
                            self.emit([Node(*expr), Text("))")]);
                        }
                        ArrowBody::Block(body) => self.emit([Block(body), Text(")")]),
                    }
                }
                Expression::Function(function) => self.function(function),
            }
            break;
        }
    }

    fn infix(&mut self, left: Expr, op: &'static str, right: Expr) {
        self.out.push('(');
        self.emit([Node(left), Text(op), Node(right), Text(")")]);
    }
}
