use super::{BoolValue, Condition, DecodeResult, Location, Node, Operation, Plan, Procedure};

mod arguments;
mod coercion;
mod selection;
mod strings;

pub use coercion::decode_coercer;

#[cfg(test)]
mod tests;

const WIRE_VERSION: u8 = 1;

struct Reader<'a> {
    bytes: &'a [u8],
    strings: Vec<&'a str>,
}

/// A prefix node either finishes immediately or waits for its first child.
enum Step<T, F> {
    Done(T),
    Child(F),
}
use Step::{Child, Done};

struct ConditionFrame<'a> {
    any: bool,
    remaining: usize,
    parts: Vec<Condition<'a>>,
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self {
            bytes,
            strings: Vec::new(),
        }
    }

    fn take(&mut self, size: usize) -> DecodeResult<&'a [u8]> {
        let (head, tail) = self.bytes.split_at_checked(size).ok_or("truncated input")?;
        self.bytes = tail;
        Ok(head)
    }

    fn done(&self) -> DecodeResult<()> {
        if self.bytes.is_empty() {
            Ok(())
        } else {
            Err("trailing bytes")
        }
    }

    fn byte(&mut self) -> DecodeResult<u8> {
        Ok(self.take(1)?[0])
    }

    fn flags(&mut self, mask: u8) -> DecodeResult<u8> {
        let bits = self.byte()?;
        if bits & !mask != 0 {
            Err("unknown flags")
        } else {
            Ok(bits)
        }
    }

    fn uint(&mut self) -> DecodeResult<u32> {
        let mut value = 0;
        for shift in [0, 7, 14, 21, 28] {
            let byte = self.byte()?;
            if shift == 28 && byte > 15 {
                return Err("integer too large");
            }
            value |= u32::from(byte & 127) << shift;
            if byte < 128 {
                return Ok(value);
            }
        }
        Err("unterminated integer")
    }

    fn index(&mut self) -> DecodeResult<usize> {
        Ok(self.uint()? as usize)
    }

    fn number(&mut self) -> DecodeResult<f64> {
        Ok(f64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }

    fn string(&mut self) -> DecodeResult<&'a str> {
        let index = self.index()?;
        self.strings.get(index).copied().ok_or("unknown string")
    }

    fn list<T>(
        &mut self,
        mut item: impl FnMut(&mut Self) -> DecodeResult<T>,
    ) -> DecodeResult<Vec<T>> {
        let count = self.count()?;
        (0..count).map(|_| item(self)).collect()
    }

    fn count(&mut self) -> DecodeResult<usize> {
        let count = self.index()?;
        if count > self.bytes.len() {
            return Err("invalid count");
        }
        Ok(count)
    }

    fn location(&mut self) -> DecodeResult<Location> {
        Ok(Location {
            line: self.uint()?,
            column: self.uint()?,
        })
    }

    fn bool_value(&mut self) -> DecodeResult<BoolValue<'a>> {
        Ok(match self.byte()? {
            0 => BoolValue::Absent,
            1 => BoolValue::Literal(false),
            2 => BoolValue::Literal(true),
            3 => BoolValue::Variable(self.string()?),
            _ => return Err("unknown boolean operand"),
        })
    }

    /// Depth-first prefix decoding. The unfinished parents grow on the heap;
    /// one leaf at a time is returned to the parent waiting for it.
    fn tree<T, F>(
        &mut self,
        read: impl Fn(&mut Self) -> DecodeResult<Step<T, F>>,
        resume: impl Fn(&mut Self, &mut F, T) -> DecodeResult<Option<T>>,
    ) -> DecodeResult<T> {
        let mut parents = Vec::new();
        let mut step = read(self)?;
        loop {
            step = match step {
                Child(frame) => {
                    parents.push(frame);
                    read(self)?
                }
                Done(value) => {
                    let Some(frame) = parents.last_mut() else {
                        return Ok(value);
                    };
                    if let Some(value) = resume(self, frame, value)? {
                        parents.pop();
                        Done(value)
                    } else {
                        read(self)?
                    }
                }
            };
        }
    }

    fn condition(&mut self) -> DecodeResult<Condition<'a>> {
        self.tree(Self::read_condition, |_, frame, part| {
            frame.parts.push(part);
            frame.remaining -= 1;
            Ok((frame.remaining == 0).then(|| {
                let parts = std::mem::take(&mut frame.parts);
                if frame.any {
                    Condition::Any(parts)
                } else {
                    Condition::All(parts)
                }
            }))
        })
    }

    fn read_condition(&mut self) -> DecodeResult<Step<Condition<'a>, ConditionFrame<'a>>> {
        let tag = self.byte()?;
        Ok(Done(match tag {
            0 => Condition::Always,
            1 => Condition::Directive {
                skip: self.bool_value()?,
                include: self.bool_value()?,
            },
            2 | 3 => {
                let count = self.count()?;
                if count != 0 {
                    return Ok(Child(ConditionFrame {
                        any: tag == 3,
                        remaining: count,
                        parts: Vec::with_capacity(count),
                    }));
                }
                if tag == 2 {
                    Condition::All(Vec::new())
                } else {
                    Condition::Any(Vec::new())
                }
            }
            4 => Condition::Shared(self.index()?),
            _ => return Err("unknown condition"),
        }))
    }
}

fn open(bytes: &[u8]) -> DecodeResult<(Reader<'_>, bool)> {
    let mut header = Reader::new(bytes);
    if header.take(4)? != b"GJIT" {
        return Err("unknown plan magic");
    }
    if header.byte()? != WIRE_VERSION {
        return Err("unknown plan version");
    }
    let offset = u32::from_le_bytes(header.take(4)?.try_into().unwrap()) as usize;
    let (opcodes, table) = bytes
        .get(9..)
        .and_then(|body| body.split_at_checked(offset.checked_sub(9)?))
        .ok_or("invalid string table offset")?;
    let (strings, escaped) = Reader::new(table).string_table()?;
    let r = Reader {
        bytes: opcodes,
        strings,
    };
    Ok((r, escaped))
}

pub fn decode(bytes: &[u8]) -> DecodeResult<Plan<'_>> {
    let (mut r, escaped) = open(bytes)?;
    if r.byte()? != 0 {
        return Err("expected executor plan");
    }
    let operation = match r.byte()? {
        0 => Operation::Query,
        1 => Operation::Mutation,
        2 => Operation::Subscription,
        _ => return Err("unknown operation"),
    };
    let plan = Plan {
        operation,
        root: r.string()?,
        nodes: r.list(|r| {
            let name = r.string()?;
            let location = r.location()?;
            Ok(Node {
                name,
                location: (location.line != 0 && location.column != 0).then_some(location),
            })
        })?,
        conditions: r.list(Reader::condition)?,
        procedures: r.list(|r| {
            Ok(Procedure {
                parent: r.string()?,
                nodes: r.list(Reader::index)?,
                value: r.value()?,
            })
        })?,
        fields: r.fields()?,
        escaped,
    };
    r.done()?;
    Ok(plan)
}
