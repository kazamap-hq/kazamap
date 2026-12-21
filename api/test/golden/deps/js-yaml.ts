// Entry point for pack golden tests (plugins/<pack>/test/golden) to reach npm dependencies: from a pack's location, api/node_modules cannot be resolved by bare name.
export * from "js-yaml"
export { default } from "js-yaml"
