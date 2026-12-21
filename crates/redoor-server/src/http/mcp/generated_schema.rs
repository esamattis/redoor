//! Generates the published JSON schemas of MCP tools from their Rust types.
//!
//! Clients load the whole catalog and some limit its size, so generated schemas are reduced
//! to what a caller needs, and nested types are inlined because not every client resolves
//! `$ref`.

use schemars::{JsonSchema, Schema, generate::SchemaSettings, transform::RecursiveTransform};
use serde_json::Value;

/// Settings shared by input and output schemas.
fn settings() -> SchemaSettings {
    SchemaSettings::draft2020_12()
        .with(|settings| settings.inline_subschemas = true)
        .with_transform(RecursiveTransform(compact))
}

/// Schema of what a tool accepts.
pub(super) fn input<T: JsonSchema>() -> Value {
    settings()
        .into_generator()
        .into_root_schema_for::<T>()
        .to_value()
}

/// Schema of what a tool returns. It describes what serde writes, so nullable fields that are
/// always sent are listed as required.
pub(super) fn output<T: JsonSchema>() -> Value {
    settings()
        .for_serialize()
        .into_generator()
        .into_root_schema_for::<T>()
        .to_value()
}

/// Removes what callers do not need from one schema.
fn compact(schema: &mut Schema) {
    // Rust type names, and integer widths that are not standard JSON Schema formats.
    schema.remove("title");
    schema.remove("format");
    // Comments on structs explain the code to maintainers; fields describe themselves.
    if schema.get("properties").is_some() {
        schema.remove("description");
    }
    flatten_enum(schema);
}

/// Turns the `oneOf` that schemars writes for an enum with commented variants into a plain
/// `enum`, which is much shorter and shown by more clients.
fn flatten_enum(schema: &mut Schema) {
    let Some(variants) = schema.get("oneOf").and_then(Value::as_array) else {
        return;
    };
    let mut names = Vec::new();
    for variant in variants {
        match (
            variant.get("const"),
            variant.get("enum").and_then(Value::as_array),
        ) {
            (Some(name), _) => names.push(name.clone()),
            (None, Some(group)) => names.extend(group.iter().cloned()),
            // A real union has to stay one.
            (None, None) => return,
        }
    }
    schema.remove("oneOf");
    schema.insert("type".into(), "string".into());
    schema.insert("enum".into(), names.into());
}
