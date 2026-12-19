import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

interface Pi {
  registerFlag(name: string, opts: { type: "string"; description: string }): void;
  getFlag(name: string): unknown;
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: object;
    execute(id: string, params: { name: string; text: string }): Promise<unknown>;
  }): void;
  on(event: "tool_call", fn: (e: { toolName: string }) => unknown): void;
}

export default function outputExtension(pi: Pi) {
  pi.registerFlag("rex-output-scope", { type: "string", description: "Pinned rex-agents output directory" });
  pi.on("tool_call", ({ toolName }) => {
    if (!["read", "ls", "grep", "find", "write_output"].includes(toolName)) {
      return { block: true, reason: "Tool unavailable in directory-scoped mode" };
    }
  });
  pi.registerTool({
    name: "write_output",
    label: "Save output",
    description: "Create or replace a text file in the assigned output folder. Use a single visible filename without a path.",
    parameters: {
      type: "object", additionalProperties: false, required: ["name", "text"],
      properties: { name: { type: "string" }, text: { type: "string" } },
    },
    async execute(_id, { name, text }) {
      const scope = pi.getFlag("rex-output-scope");
      if (typeof scope !== "string") throw Error("No output folder configured");
      const { root, dev, ino } = JSON.parse(scope);
      const result = spawnSync(process.execPath, [fileURLToPath(new URL("./store-output.js", import.meta.url))], {
        cwd: root, input: JSON.stringify({ name, text, dev, ino }), timeout: 10000,
        env: {}, stdio: ["pipe", "ignore", "ignore"],
      });
      if (result.status !== 0) throw Error("Write refused. Use a plain filename inside the assigned folder.");
      return { content: [{ type: "text", text: "Saved " + name }], details: {} };
    },
  });
}
