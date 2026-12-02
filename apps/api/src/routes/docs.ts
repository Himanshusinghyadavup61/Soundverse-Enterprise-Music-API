import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import yaml from 'js-yaml';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function loadOpenApiYaml(): Promise<string> {
  const candidates = [
    path.resolve(process.cwd(), 'openapi.yaml'),
    path.resolve(process.cwd(), '../../openapi.yaml'),
    path.resolve(__dirname, '../../../../openapi.yaml'),
  ];
  for (const p of candidates) {
    try {
      return await fs.readFile(p, 'utf8');
    } catch {
      // try next path
    }
  }
  throw new Error('openapi.yaml not found');
}

export function registerDocsRoutes(app: FastifyInstance) {
  app.get('/openapi.yaml', async (_req, reply) => {
    const raw = await loadOpenApiYaml();
    return reply.type('application/yaml; charset=utf-8').send(raw);
  });

  app.get('/openapi.json', async (_req, reply) => {
    const raw = await loadOpenApiYaml();
    const parsed = yaml.load(raw);
    return reply.send(parsed);
  });

  app.get('/docs', async (_req, reply) => {
    return reply.type('text/html; charset=utf-8').send(`<!doctype html>
<html>
  <head>
    <title>Soundverse Enterprise API Docs</title>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
  </head>
  <body>
    <script id="api-reference" data-url="/openapi.json"></script>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
  </body>
</html>`);
  });
}
