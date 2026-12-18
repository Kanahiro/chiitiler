import { createFactory } from 'hono/factory';

import type { Cache } from '../cache/index.js';
import type { Chiitiler, Crs } from '../render/index.js';

type RouteOptions = {
    cache: Cache;
    /** The largest image side in pixels. */
    maxSize?: number;
    /** `Cache-Control` of rendered images, if any. */
    cacheControl?: string;
    /** CRSs requests can render in with `?crs=<id>`. */
    crs?: CrsCatalog;
    /** Renders in progress (waiting included) beyond which requests answer 503. Default: no limit. */
    maxRenders?: number;
};

/** CRSs by id. */
type CrsCatalog = {
    ids: string[];
    /** The CRS of `id`, or undefined for an unknown id. */
    get: (id: string) => Promise<Crs | undefined>;
};

/** What handlers read from `c.var` (set by `routes()`). */
type Env = {
    Variables: {
        chiitiler: Chiitiler;
        /** `renders` counts renders in progress, for every image route. */
        options: RouteOptions & { renders: { count: number } };
    };
};

const factory = createFactory<Env>();

export { type CrsCatalog, type Env, factory, type RouteOptions };
