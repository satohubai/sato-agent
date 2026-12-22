// Preloaded (node --require) into npm by test/packaging.test.js: npm reads `process.version` for its `engines` check, so this makes it
// judge every package as the Node named in SATO_FAKE_NODE would. (npm has no setting for that: `npm_config_node_version` is ignored.)
const v = process.env.SATO_FAKE_NODE;
if (v) Object.defineProperty(process, "version", { value: `v${v}`, enumerable: true });
