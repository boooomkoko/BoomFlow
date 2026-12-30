// Managed read-only capability descriptor for the Gerber / .art WebUI viewer.
// All Gerber parsing and rendering happens inside the isolated bfplugin:// iframe.
function plan(ctx) {
  return {
    operations: [],
    report: {
      viewer: "rs274x-canvas-v1",
      host: "standalone",
      fileInput: "user-selected File API only",
      args: ctx.args || {}
    }
  };
}

module.exports = { plan };
