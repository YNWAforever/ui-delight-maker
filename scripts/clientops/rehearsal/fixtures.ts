import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { CLIENTOPS_MIGRATION_PATHS } from "@/lib/clientops-relationship-schema";
import { runClientOpsMigrations } from "@/server/db/clientops-migrations";

/** A loopback app server that serves the production route handlers as real HTTP. */
export type RehearsalRoute = {
  server: {
    handlers: Record<string, (input: { request: Request }) => Promise<Response>>;
  };
};

export type LoopbackServer = {
  url: string;
  close(): Promise<void>;
};

function requestFromNode(req: IncomingMessage, baseUrl: string): Promise<Request> {
  return (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(key, value);
      else if (Array.isArray(value)) headers.set(key, value.join(","));
    }
    const body = Buffer.concat(chunks);
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    return new Request(baseUrl + path, {
      method: req.method ?? "POST",
      headers,
      ...(body.length > 0 ? { body } : {}),
    });
  })();
}

/**
 * Starts the one loopback HTTP listener the real n8n worker and the scenario's MCP client share.
 *
 * `routes` maps a pathname to the imported TanStack route object; its POST handler receives the
 * reconstructed `Request`, so token checks, payload parsing and the audit writer are the real
 * ones rather than a test double.
 */
export async function startLoopbackRoutes(options: {
  port: number;
  routes: Readonly<Record<string, RehearsalRoute>>;
}): Promise<LoopbackServer> {
  const baseUrl = `http://127.0.0.1:${options.port}`;
  const server: Server = createServer((req, res) => {
    void (async () => {
      try {
        await serve(req, res, baseUrl, options.routes);
      } catch (error) {
        console.error(
          "[rehearsal] loopback route failed",
          error instanceof Error ? error.name : "unknown",
        );
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => resolve());
  });
  return {
    url: baseUrl,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function serve(
  req: IncomingMessage,
  res: ServerResponse,
  baseUrl: string,
  routes: Readonly<Record<string, RehearsalRoute>>,
): Promise<void> {
  const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  const route = routes[pathname];
  if (!route) {
    res.writeHead(404).end();
    return;
  }
  const response = await route.server.handlers.POST({
    request: await requestFromNode(req, baseUrl),
  });
  const body = Buffer.from(await response.arrayBuffer());
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers).end(body);
}

export type RehearsalDatabase = {
  pool: Pool;
  name: string;
  drop(): Promise<void>;
};

/** A unique database on the loopback test server, migrated and dropped after the scenario. */
export async function createRehearsalDatabase(input: {
  adminUrl: string;
  prefix: string;
}): Promise<RehearsalDatabase> {
  const name = `${input.prefix}${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: input.adminUrl });
  await admin.query(`create database "${name}"`);
  const url = new URL(input.adminUrl);
  url.pathname = "/" + name;
  const pool = new Pool({ connectionString: url.toString(), max: 12 });
  try {
    await runClientOpsMigrations(
      pool,
      await Promise.all(
        CLIENTOPS_MIGRATION_PATHS.map(async (path) => ({
          path,
          sql: await readFile(path, "utf8"),
        })),
      ),
    );
  } catch (error) {
    await pool.end();
    await admin.query(`drop database if exists "${name}"`).catch(() => undefined);
    await admin.end();
    throw error;
  }
  return {
    pool,
    name,
    async drop() {
      await pool.end();
      await admin.query(`drop database if exists "${name}"`);
      await admin.end();
    },
  };
}
