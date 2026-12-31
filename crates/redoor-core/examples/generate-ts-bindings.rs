//! Writes the TypeScript types of the REST API to `bindings.ts`.
//!
//! Run it with `scripts/generate-ts-bindings`. An example instead of a binary, so that normal
//! builds neither compile it nor enable the `bindings` feature it needs.

use anyhow::{Context, Result, ensure};
// Links the crates whose types are exported; nothing else here refers to them.
use redoor_core as _;
use redoor_protocol as _;
use specta::datatype::{DataType, Fields};
use specta_typescript::Typescript;
use std::path::Path;

/// Keeps specta from marking a field as optional only because Rust accepts input without it,
/// which it does for every `Option` and `#[serde(default)]`. The server always sends those
/// fields, so optional types would force pointless checks on the UI. Request fields that may
/// be left out say so with `#[specta(optional)]`.
fn require_sent_fields(fields: &mut Fields) {
    let Fields::Named(named) = fields else {
        return;
    };
    for (_, field) in &mut named.fields {
        field.attributes.remove("specta:nullable");
        field.attributes.remove("serde:field:default");
    }
}

/// Exports to a string first, so a type that cannot be exported leaves the existing bindings
/// untouched.
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let mut types = specta::collect();
    ensure!(!types.is_empty(), "no types were collected");
    types.for_each_named_mut(|named| match &mut named.ty {
        Some(DataType::Struct(object)) => {
            object.attributes.remove("serde:container:default");
            require_sent_fields(&mut object.fields);
        }
        Some(DataType::Enum(choice)) => {
            for (_, variant) in &mut choice.variants {
                require_sent_fields(&mut variant.fields);
            }
        }
        _ => {}
    });
    let bindings = Typescript::default()
        .header("// Run scripts/generate-ts-bindings to update this file.\n")
        .export(&types, specta_serde::Format)
        .context("exporting the types failed")?;
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../bindings.ts");
    tokio::fs::write(path, bindings).await?;
    Ok(())
}
