import type { Server } from 'node:http';

import { Hono } from 'hono/quick';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { serve } from '@hono/node-server';

import type { Cache } from '../cache/index.js';
import { getDebugPage, getEditorPage } from './debug.js';
import type { CrsCatalog } from './factory.js';
import { routes } from './routes.js';
import { log } from '../log.js';

type InitServerOptions = {
    cache: Cache;
    port: number;
    debug: boolean;
    /** The largest image side in pixels. Default: 4096. */
    maxSize?: number;
    /** `Cache-Control` of rendered images (e.g. `public, max-age=86400`). Default: none. */
    cacheControl?: string;
    /** Origins allowed by CORS: `*`, or a list. Default: none (no CORS headers). */
    corsOrigins?: string[];
    /** CRSs requests can render in with `?crs=<id>`. Default: none. */
    crs?: CrsCatalog;
    /** Renders in progress (waiting included) beyond which requests answer 503. Default: no limit. */
    maxRenders?: number;
};

type InitializedServer = {
    app: Hono;
    start: () => void;
};

/** How long a shutdown waits for requests in progress. */
const SHUTDOWN_TIMEOUT_MS = 10_000;

function initServer(options: InitServerOptions): InitializedServer {
    const hono = new Hono();
    hono.onError((err, c) => {
        if (!(err instanceof HTTPException)) {
            log('ERROR', 'request failed', {
                method: c.req.method,
                path: c.req.path,
                error: err,
            });
            return c.text('Internal Server Error', 500);
        }
        // A request that failed validation (defineHandler): the message of its first issue, as text.
        const cause = err.cause as
            | { issues?: { issues: { message: string }[] }[] }
            | undefined;
        const issue = cause?.issues?.[0]?.issues[0];
        return issue ? c.text(issue.message, 400) : err.getResponse();
    });
    if (options.corsOrigins?.length) {
        const [first] = options.corsOrigins;
        hono.use(
            '*',
            cors({ origin: first === '*' ? '*' : options.corsOrigins }),
        );
    }
    if (options.debug) {
        hono.get('/debug', getDebugPage);
        hono.get('/editor', getEditorPage);
    }
    hono.get('/health', (c) => c.text('OK'));
    hono.route(
        '/',
        routes({
            cache: options.cache,
            maxSize: options.maxSize,
            cacheControl: options.cacheControl,
            crs: options.crs,
            maxRenders: options.maxRenders,
        }),
    );

    return {
        app: hono,
        start: () => {
            const server = serve({
                port: options.port,
                fetch: hono.fetch,
            }) as Server;
            // Stop accepting connections, let requests in progress finish, then exit.
            const shutdown = () => {
                log('INFO', 'shutting down server');
                server.close(() => process.exit(0));
                server.closeIdleConnections();
                setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS).unref();
            };
            process.once('SIGINT', shutdown);
            process.once('SIGTERM', shutdown);
        },
    };
}

export { initServer, type InitServerOptions };
