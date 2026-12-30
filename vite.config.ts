import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Local dev-only server proxy so commercial SOTA STT (OpenAI gpt-4o-transcribe)
 * and LLM (OpenRouter) can be exercised live without ever embedding API keys in
 * client bundles or git. Never returns secret values to the browser.
 */
function localApiProxyPlugin(): Plugin {
  return {
    name: 'sokgisa-local-api-proxy',
    configureServer(server) {
      server.middlewares.use('/api/health', (_req, res) => {
        const hasAssemblyAi = Boolean(process.env.ASSEMBLYAI_API_KEY);
        const hasOpenAi = Boolean(process.env.OPENAI_API_KEY_REAL || process.env.OPENAI_API_KEY);
        const hasOpenRouter = Boolean(process.env.OPENROUTER_API_KEY);
        const hasMyProxy = Boolean(process.env.MYPROXY_API_KEY);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ hasAssemblyAi, hasOpenAi, hasOpenRouter, hasMyProxy }));
      });

      server.middlewares.use('/api/stt/assemblyai-token', async (req, res) => {
        const clientKey = String(req.headers['x-assemblyai-key'] || '').trim();
        const apiKey = clientKey || process.env.ASSEMBLYAI_API_KEY || '';
        if (!apiKey) {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: 'ASSEMBLYAI_API_KEY not configured' }));
          return;
        }
        try {
          const upstream = await fetch('https://token.assemblyai.com/v1/token', {
            method: 'POST',
            headers: {
              Authorization: apiKey,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              product: 'streaming',
              expires_in_seconds: 60,
              max_session_duration_seconds: 3600,
            }),
          });
          res.statusCode = upstream.status;
          res.setHeader('Content-Type', 'application/json');
          res.end(Buffer.from(await upstream.arrayBuffer()));
        } catch (err) {
          res.statusCode = 502;
          res.end(JSON.stringify({ error: String(err) }));
        }
      });
      server.middlewares.use('/api/stt/openai', async (req, res) => {
        const apiKey = process.env.OPENAI_API_KEY_REAL || process.env.OPENAI_API_KEY;
        if (!apiKey) {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: 'OPENAI_API_KEY not configured on server' }));
          return;
        }
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const body = Buffer.concat(chunks);
          const contentType = req.headers['content-type'] || 'multipart/form-data';
          const upstream = await fetch('https://api.openai.com/v1/audio/transcriptions', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': contentType,
            },
            body,
          });
          res.statusCode = upstream.status;
          res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/json');
          res.end(Buffer.from(await upstream.arrayBuffer()));
        } catch (err) {
          res.statusCode = 502;
          res.end(JSON.stringify({ error: String(err) }));
        }
      });

      server.middlewares.use('/api/llm/chat', async (req, res) => {
        // Priority: myproxy (OpenAI-compatible gateway) → OpenRouter → OpenAI
        const myKey = process.env.MYPROXY_API_KEY;
        const myBase = (process.env.MYPROXY_BASE_URL || 'https://proxy.nomadamas.org/v1').replace(/\/+$/, '');
        const orKey = process.env.OPENROUTER_API_KEY;
        const oaKey = process.env.OPENAI_API_KEY_REAL || process.env.OPENAI_API_KEY;
        const route = myKey ? 'myproxy' : orKey ? 'openrouter' : oaKey ? 'openai' : null;
        if (!route) {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: 'No LLM API key configured on server' }));
          return;
        }
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          const endpoint =
            route === 'myproxy'
              ? `${myBase}/chat/completions`
              : route === 'openrouter'
                ? 'https://openrouter.ai/api/v1/chat/completions'
                : 'https://api.openai.com/v1/chat/completions';
          if (route === 'myproxy') {
            // Gateway rejects OpenRouter-only fields and json_object response_format
            delete parsed.reasoning;
            delete parsed.provider;
            delete parsed.response_format;
            parsed.model = process.env.MYPROXY_LLM_MODEL || 'claude-sonnet-4.5';
          } else if (route === 'openrouter' && !String(parsed.model || '').includes('/')) {
            parsed.model = 'google/gemini-3.1-flash-lite';
          }
          const apiKey = route === 'myproxy' ? myKey : route === 'openrouter' ? orKey : oaKey;
          const upstream = await fetch(endpoint, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
              ...(route === 'openrouter' ? { 'HTTP-Referer': 'http://127.0.0.1:5173', 'X-Title': 'Sokgisa Copilot' } : {}),
            },
            body: JSON.stringify(parsed),
          });
          res.statusCode = upstream.status;
          res.setHeader('Content-Type', 'application/json');
          res.end(Buffer.from(await upstream.arrayBuffer()));
        } catch (err) {
          res.statusCode = 502;
          res.end(JSON.stringify({ error: String(err) }));
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), localApiProxyPlugin()],
  server: {
    port: 5173,
    host: '127.0.0.1',
  },
});
