#!/usr/bin/env node

/**
 * Doktor MCP Server
 *
 * Searches 56,000+ verified doctors in Mexico via doktor.mx
 * Runs as a stdio MCP server that proxies to the doktor.mx remote API.
 *
 * https://doktor.mx
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const API_URL = process.env.DOKTOR_API_URL || "https://api.doktor.mx";
const MCP_ENDPOINT = `${API_URL}/mcp`;

// ── Remote MCP Client ──

let sessionId: string | null = null;
let requestId = 0;

async function mcpRequest(
  method: string,
  params?: Record<string, unknown>
): Promise<unknown> {
  const id = ++requestId;
  const body: Record<string, unknown> = {
    jsonrpc: "2.0",
    method,
    id,
  };
  if (params) body.params = params;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (sessionId) {
    headers["Mcp-Session-Id"] = sessionId;
  }

  const res = await fetch(MCP_ENDPOINT, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  // Capture session ID from first response
  const sid = res.headers.get("Mcp-Session-Id");
  if (sid) sessionId = sid;

  if (!res.ok) {
    throw new Error(`MCP request failed: ${res.status} ${res.statusText}`);
  }

  const json = (await res.json()) as {
    result?: unknown;
    error?: { code: number; message: string };
  };
  if (json.error) {
    throw new Error(`MCP error ${json.error.code}: ${json.error.message}`);
  }
  return json.result;
}

async function initRemoteSession(): Promise<void> {
  await mcpRequest("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "doktor-mcp-server", version: "1.0.0" },
  });
  // Send initialized notification
  const id = ++requestId;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (sessionId) headers["Mcp-Session-Id"] = sessionId;
  await fetch(MCP_ENDPOINT, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
      id,
    }),
  });
}

interface RemoteToolResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

interface McpToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

function normalizeResult(raw: RemoteToolResult): McpToolResult {
  return {
    content: (raw.content || []).map((c) => ({
      type: "text" as const,
      text: String(c.text || ""),
    })),
    ...(raw.isError ? { isError: true } : {}),
  };
}

async function callRemoteTool(
  name: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  if (!sessionId) {
    await initRemoteSession();
  }

  try {
    const result = (await mcpRequest("tools/call", {
      name,
      arguments: args,
    })) as RemoteToolResult;
    return normalizeResult(result);
  } catch (err) {
    // Retry once if session expired
    sessionId = null;
    await initRemoteSession();
    const result = (await mcpRequest("tools/call", {
      name,
      arguments: args,
    })) as RemoteToolResult;
    return normalizeResult(result);
  }
}

// ── MCP Server ──

const server = new McpServer({
  name: "doktor-mcp-server",
  version: "1.0.0",
});

// ── Tool: buscar_doctor ──
server.tool(
  "buscar_doctor",
  "Search for doctors in Mexico by medical specialty, city, state, or name. Returns a list of matching doctors with their specialties, location, ratings, contact info, and profile links on doktor.mx.",
  {
    especialidad: z
      .string()
      .optional()
      .describe('Medical specialty (e.g. "cardiologia", "Pediatria")'),
    ciudad: z
      .string()
      .optional()
      .describe('City name (e.g. "monterrey", "Guadalajara")'),
    estado: z
      .string()
      .optional()
      .describe('Mexican state (e.g. "nuevo-leon", "Jalisco")'),
    nombre: z
      .string()
      .optional()
      .describe('Doctor name (e.g. "Juan Perez")'),
    limit: z
      .number()
      .min(1)
      .max(50)
      .default(10)
      .optional()
      .describe("Number of results (default 10, max 50)"),
  },
  async (params) => callRemoteTool("buscar_doctor", params)
);

// ── Tool: ver_perfil ──
server.tool(
  "ver_perfil",
  "Get the full profile of a specific doctor by their URL slug. Returns biography, specialties, office locations with addresses and hours, consultation prices, accepted insurance, patient reviews, and whether they have an AI booking assistant on doktor.mx.",
  {
    slug: z
      .string()
      .describe('Doctor URL slug (e.g. "dr-juan-perez-monterrey")'),
  },
  async (params) => callRemoteTool("ver_perfil", params)
);

// ── Tool: especialidades_disponibles ──
server.tool(
  "especialidades_disponibles",
  "List all available medical specialties in the doktor.mx directory with the number of registered doctors in each one.",
  {},
  async () => callRemoteTool("especialidades_disponibles", {})
);

// ── Tool: ciudades_disponibles ──
server.tool(
  "ciudades_disponibles",
  "List cities in Mexico that have registered doctors on doktor.mx. Can be filtered by state.",
  {
    estado: z
      .string()
      .optional()
      .describe('Filter by state (e.g. "nuevo-leon", "Jalisco")'),
  },
  async (params) => callRemoteTool("ciudades_disponibles", params)
);

// ── Tool: estados_disponibles ──
server.tool(
  "estados_disponibles",
  "List states in Mexico that have registered doctors on doktor.mx, with the total number of doctors in each.",
  {},
  async () => callRemoteTool("estados_disponibles", {})
);

// ── Tool: verificar_cedula ──
server.tool(
  "verificar_cedula",
  "Verify if a doctor has a valid professional license (cedula profesional) registered with the SEP (Mexico's education authority). Search by license number or doctor name.",
  {
    cedula: z
      .string()
      .optional()
      .describe("Professional license number (cedula profesional)"),
    nombre: z
      .string()
      .optional()
      .describe('Doctor name to search (e.g. "Juan Perez")'),
  },
  async (params) => callRemoteTool("verificar_cedula", params)
);

// ── Tool: buscar_por_padecimiento ──
server.tool(
  "buscar_por_padecimiento",
  "Given a medical condition or disease, find which specialists treat it and available doctors on doktor.mx. Returns recommended specialties, related health articles, and matching doctors.",
  {
    padecimiento: z
      .string()
      .describe(
        'Medical condition or disease (e.g. "diabetes", "hipertension", "dolor de espalda")'
      ),
    ciudad: z
      .string()
      .optional()
      .describe('Filter by city (e.g. "monterrey", "Ciudad de Mexico")'),
    estado: z
      .string()
      .optional()
      .describe('Filter by state (e.g. "nuevo-leon", "Jalisco")'),
    limit: z
      .number()
      .min(1)
      .max(30)
      .default(10)
      .optional()
      .describe("Number of doctor results (default 10, max 30)"),
  },
  async (params) => callRemoteTool("buscar_por_padecimiento", params)
);

// ── Tool: buscar_por_sintoma ──
server.tool(
  "buscar_por_sintoma",
  "Given a symptom, suggest possible conditions and specialists on doktor.mx. Always includes a medical disclaimer. Does NOT provide diagnoses.",
  {
    sintoma: z
      .string()
      .describe(
        'Symptom to search for (e.g. "dolor de cabeza", "fiebre", "mareos")'
      ),
    ciudad: z
      .string()
      .optional()
      .describe("Filter doctors by city"),
    limit: z
      .number()
      .min(1)
      .max(20)
      .default(10)
      .optional()
      .describe("Number of doctor results (default 10, max 20)"),
  },
  async (params) => callRemoteTool("buscar_por_sintoma", params)
);

// ── Tool: buscar_por_seguro ──
server.tool(
  "buscar_por_seguro",
  "Search for doctors on doktor.mx who accept a specific health insurance plan. Can be filtered by specialty and city.",
  {
    seguro: z
      .string()
      .describe(
        'Insurance company name (e.g. "GNP", "AXA", "Mapfre", "MetLife")'
      ),
    especialidad: z
      .string()
      .optional()
      .describe('Filter by specialty (e.g. "cardiologia", "Pediatria")'),
    ciudad: z
      .string()
      .optional()
      .describe('Filter by city (e.g. "monterrey", "Guadalajara")'),
    limit: z
      .number()
      .min(1)
      .max(30)
      .default(10)
      .optional()
      .describe("Number of results (default 10, max 30)"),
  },
  async (params) => callRemoteTool("buscar_por_seguro", params)
);

// ── Tool: buscar_articulo_salud ──
server.tool(
  "buscar_articulo_salud",
  "Search health articles on doktor.mx about medical conditions, treatments, symptoms, and prevention. Returns articles with title, summary, and link.",
  {
    query: z
      .string()
      .describe(
        'Search query (e.g. "diabetes", "dolor de cabeza tratamiento", "prevencion cancer")'
      ),
    limit: z
      .number()
      .min(1)
      .max(20)
      .default(10)
      .optional()
      .describe("Number of results (default 10, max 20)"),
  },
  async (params) => callRemoteTool("buscar_articulo_salud", params)
);

// ── Start ──

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Doktor MCP Server running on stdio");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
