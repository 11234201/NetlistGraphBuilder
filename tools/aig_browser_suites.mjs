// Spell out the historical filenames. A fixed manifest also keeps CLI
// selection separate from paths passed to the test subprocess.
export const aigBrowserGroups = Object.freeze({
  import: ["aig-import-batch-e2e", "aig-quick-input-e2e", "aig_paste_dialog_e2e", "aig_level_e2e", "aig_ci_input_e2e"],
  paths: ["aig_search_first_e2e", "aig_focused_e2e", "aig_navigation_e2e", "aig_path_identity_e2e", "aig_phase_e2e"],
  analysis: ["aig_structure_e2e", "aig_analysis_display_e2e", "blif_names_e2e", "aig_list_failure_e2e"],
  graphs: ["aig-storage-e2e", "aig_collection_manager_e2e", "aig_views_e2e", "aig-shell-e2e"],
  export: ["aig-workbench-e2e", "aig-interactions-e2e", "aig_gesture_details_e2e", "aig_canvas_usage_e2e",
    "aig_command_output_e2e"]
});

export const aigBrowserFiles = new Map(Object.values(aigBrowserGroups).flat().map(file =>
  [file.replace(/[-_]e2e$/, "").replaceAll("-", "_"), file + ".mjs"]));

export function selectAigBrowserSuites(groups) {
  const requested = groups.length ? groups : Object.keys(aigBrowserGroups);
  if (requested.some(group => !Object.hasOwn(aigBrowserGroups, group))) {
    throw new Error("Choose AIG groups from " + Object.keys(aigBrowserGroups).join(", "));
  }
  const files = new Set(requested.flatMap(group => aigBrowserGroups[group]));
  return [...aigBrowserFiles].filter(([, file]) => files.has(file.slice(0, -4))).map(([name]) => name);
}
