// Exercise the real remote panel dispatcher against the mounted workbench.
export async function aigPanelCommand(page, name, ...args) {
  return page.evaluate(async ({ name, args }) => {
    const { createPanelCommands } = await import("/src/app/remote_panel_commands.js");
    const execute = createPanelCommands({ document, context: () => ({ mode: "AIG" }) });
    try { return execute({ name, args }); }
    catch (error) {
      if (error.code === "PAGE_OUT_OF_RANGE" || error.code === "UNAVAILABLE") return { code: error.code };
      throw error;
    }
  }, { name, args });
}
