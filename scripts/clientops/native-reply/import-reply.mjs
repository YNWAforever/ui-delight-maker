import { readFileSync, writeFileSync } from "node:fs";

// The API export has no instance-specific workflow ID. Supply a stable ID for CLI publication.
const workflow = JSON.parse(readFileSync("/fixture/reply.json", "utf8"));
writeFileSync("/tmp/reply.json", JSON.stringify([{ ...workflow, id: "clientopsSandboxReply" }]));
