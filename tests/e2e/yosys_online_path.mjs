import assert from "node:assert/strict";
import { ready } from "./yosys_online_measure.mjs";

export async function verifyShellPath({ page, evaluate, measure, gate }) {
  const mode = page.locator("#netlistConnectionModeSelect");
  assert.equal(await mode.inputValue(), "bus");
  const id = await measure("locate", async () => {
    const nodeId = await evaluate(`
      set pathGate [encoding convertfrom utf-8 [binary format H* ${Buffer.from(gate).toString("hex")}]]
      result selection set $pathGate
      set pathCell [dict get [result selection zoom] selection]
      if {[dict get $pathCell name] ne $pathGate || [dict get $pathCell kind] ne "cell" ||
          [dict get $pathCell sourceRevision] != 6 || [dict get $pathCell moduleName] ne $::core ||
          [dict get $pathCell occurrencePath] ne "u_core"} {error "Wrong Shell selection"}
      set pathId [dict get $pathCell id]`, "locate");
    await page.waitForFunction(async id => {
      const { getViewportHost } = await import("/src/ui/viewport_host.js");
      const host = getViewportHost(document.querySelector("#schematicMount"));
      const rect = host.getViewportRect();
      return host.backend === "canvas" && !host.inspect().painting && host.getSelection().nodeIds.includes(id) &&
        host.hitTest(rect.left + rect.width / 2, rect.top + rect.height / 2)?.nodeId === id;
    }, nodeId);
    return nodeId;
  });

  const root = await measure("focus", async () => {
    const active = await evaluate(`
      set pathFocus [dict get [gui_focus $pathGate -wait] result]
      if {[dict get $pathFocus mode] ne "focused" || [dict get $pathFocus roots] ne [list $pathId]} {
          error "Wrong Focused roots"
      }
      dict get $pathFocus active`, "focus");
    assert.equal(active, id);
    await ready(page);
    return evaluate(`
      set pathRoot [dict get [result inspect show $pathId --tab source] object]
      if {[dict get $pathRoot sourceRevision] != 6 || [dict get $pathRoot occurrencePath] ne "u_core"} {
          error "Wrong Focused root source"
      }
      dict get $pathRoot name`, "focus-inspect");
  });
  assert.equal(root, gate);

  // Select a real adjacent cell from this revision's connectivity. Resolve both
  // typed keys in the active Buses projection instead of reusing a display label.
  const [from, to] = await measure("path-find", async () => (await evaluate(String.raw`
    checkCore 6
    set pair {}
    foreach pin [dict get [result inspect connections $pathId] items] {
        foreach peer [dict get $pin peerTargets] {
            set other [dict get $peer id]
            if {![string match cell:* $other] || $other eq $pathId} {continue}
            set pair [list $pathId $other]
            if {[dict get $pin direction] eq "input"} {set pair [lreverse $pair]}
            break
        }
        if {[llength $pair]} {break}
    }
    if {![llength $pair]} {error "Clicked ABC gate has no adjacent cell"}
    set pathLabels {}
    foreach endpoint $pair {
        for {set p 1} {1} {incr p} {
            set found [result path find $endpoint --local --page-number $p]
            set matches {}
            foreach item [dict get $found entries] {
                if {[dict get $item kind] eq "cell" && [dict get $item key] eq $endpoint} {
                    lappend matches [dict get $item label]
                }
            }
            if {[llength $matches] || ![dict get $found more]} {break}
        }
        if {[llength $matches] != 1} {error "Expected a unique local cell endpoint for $endpoint"}
        lappend pathLabels [lindex $matches 0]
    }
    join $pathLabels "\n"`, "path-find")).split("\n"));
  assert.ok(from !== to && [from, to].includes(gate));
  const length = await measure("path-apply", async () => {
    const status = await evaluate(`
      set applied [gui_show_path -from [lrange $pair 0 0] -to [lrange $pair 1 1] -wait]
      list [dict get $applied status] [dict get $applied result status]`, "path-apply");
    assert.equal(status, "committed complete");
    await page.locator("#pathReportDialog").waitFor({ state: "visible" });
    const levels = await evaluate(`
      foreach section {starts ends} key $pair label $pathLabels {
          set rows [dict get [result path report $section] entries]
          set row [lindex $rows 0]
          if {[llength $rows] != 1 || [dict get $row key] ne $key || [dict get $row name] ne $label ||
              ![dict get $row reachable] || ![dict get $row visible]} {error "Incorrect path $section"}
      }
      dict get $row max`, "path-report");
    assert.ok(Number.isSafeInteger(Number(levels)) && Number(levels) > 0);
    return Number(levels);
  });

  await measure("path-clear", async () => {
    await page.locator('#pathReportDialog [data-path-action="close-report"]').click();
    assert.equal(await evaluate("dict get [result path clear] enabled", "path-clear"), "false");
    await ready(page);
  });
  await measure("path-whole", async () => {
    assert.equal(await evaluate("dict get [result view whole] mode", "path-whole"), "whole");
    await ready(page, true);
  });
  assert.equal(await mode.inputValue(), "bus");
  await evaluate("checkCore 6");
  return { gate, root, from, to, length, revision: 6 };
}
