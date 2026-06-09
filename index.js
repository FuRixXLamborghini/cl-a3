#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import axios from "axios";
import * as cheerio from "cheerio";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_FILE = path.join(__dirname, "sqf_cache.json");

// Inicializar caché
async function loadCache() {
  try {
    const data = await fs.readFile(CACHE_FILE, "utf-8");
    return JSON.parse(data);
  } catch (error) {
    return {};
  }
}

async function saveCache(cache) {
  await fs.writeFile(CACHE_FILE, JSON.stringify(cache, null, 2), "utf-8");
}

const server = new Server(
  {
    name: "mcp-sqf-wiki",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// Definir las herramientas que Claude podrá usar de forma autónoma
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "search_sqf_wiki",
        description: "Busca en la wiki de Bohemia Interactive comandos, funciones o conceptos de SQF en Arma 3. Úsalo cuando no sepas si algo existe o cómo se llama exactamente.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Término de búsqueda (ej. 'createVehicle', 'arrays', 'event handlers')" }
          },
          required: ["query"]
        }
      },
      {
        name: "get_sqf_docs",
        description: "Obtiene la documentación completa, sintaxis y ejemplos de una función o comando SQF específico de la wiki de Arma 3. Úsalo para aprender a usar un comando antes de programar.",
        inputSchema: {
          type: "object",
          properties: {
            page_title: { type: "string", description: "El título exacto de la página (ej. 'createVehicle', 'BIS_fnc_spawnGroup')" }
          },
          required: ["page_title"]
        }
      },
      {
        name: "save_manual_docs",
        description: "Si la wiki pide verificación humana, el usuario te pasará el texto de la página. Usa esta herramienta para guardar esa información en tu caché local y aprenderla para el futuro.",
        inputSchema: {
          type: "object",
          properties: {
            page_title: { type: "string" },
            content: { type: "string", description: "El contenido proporcionado por el humano." }
          },
          required: ["page_title", "content"]
        }
      }
    ]
  };
});

// Lógica de las herramientas
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const cache = await loadCache();

  if (request.params.name === "search_sqf_wiki") {
    const query = request.params.arguments.query;
    try {
      // Usamos la API de MediaWiki para buscar (suele evitar captchas)
      const res = await axios.get("https://community.bistudio.com/mediawiki/api.php", {
        params: { action: "opensearch", search: query, limit: 10, format: "json" },
        headers: { "User-Agent": "Claude-MCP-SQF-Bot/1.0" }
      });
      return { content: [{ type: "text", text: `Resultados encontrados:\n${JSON.stringify(res.data[1], null, 2)}` }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Error en la búsqueda: ${error.message}` }], isError: true };
    }
  }

  if (request.params.name === "get_sqf_docs") {
    const title = request.params.arguments.page_title;
    
    // 1. Revisar Caché
    if (cache[title]) {
      return { content: [{ type: "text", text: `[RECUPERADO DE CACHÉ]\n${cache[title]}` }] };
    }

    // 2. Si no está en caché, ir a la web
    const url = `https://community.bistudio.com/wiki/${encodeURIComponent(title)}`;
    try {
      const res = await axios.get(url, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36" }
      });

      const html = res.data;

      // 3. Detectar bloqueo de humano / Cloudflare
      if (html.includes("Cloudflare") || html.includes("Just a moment...") || html.includes("captcha")) {
        return {
          content: [{
            type: "text", 
            text: `ATENCIÓN CLAUDE: La wiki de Bohemia ha bloqueado la petición con una verificación humana. Detente e infórmale esto al usuario. Pídele que abra esta URL en su navegador: ${url} y que copie y pegue el contenido de la página aquí en el chat. Cuando te lo dé, usa la herramienta 'save_manual_docs' para memorizarlo.`
          }]
        };
      }

      // Parsear la información relevante con Cheerio
      const $ = cheerio.load(html);
      const contentDiv = $("#mw-content-text").text();
      
      // Limpiar un poco el texto para no gastar demasiados tokens
      const cleanContent = contentDiv.replace(/\n\s*\n/g, '\n').substring(0, 15000);

      // Guardar en caché
      cache[title] = cleanContent;
      await saveCache(cache);

      return { content: [{ type: "text", text: cleanContent }] };

    } catch (error) {
      if (error.response && [403, 503].includes(error.response.status)) {
         return {
          content: [{
            type: "text", 
            text: `ATENCIÓN CLAUDE: Error ${error.response.status}. Probablemente hay un Captcha. Pídele al usuario que abra ${url}, copie el texto y te lo pase para guardarlo con 'save_manual_docs'.`
          }]
        };
      }
      return { content: [{ type: "text", text: `Error obteniendo la página: ${error.message}` }], isError: true };
    }
  }

  if (request.params.name === "save_manual_docs") {
    const { page_title, content } = request.params.arguments;
    cache[page_title] = content;
    await saveCache(cache);
    return { content: [{ type: "text", text: `¡Documentación de ${page_title} guardada en caché con éxito! Ahora ya sé cómo usarlo.` }] };
  }

  throw new Error("Herramienta no encontrada");
});

// Arrancar servidor
const transport = new StdioServerTransport();
server.connect(transport).catch(console.error);