import { createHash } from 'node:crypto';

import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { defineHandler } from 'hono/handler';
import * as z from 'zod';
import type { StyleSpecification } from '@maplibre/maplibre-gl-style-spec';

import { isSupportedFormat, isValidStylejson } from './utils.js';
import {
    Chiitiler,
    type Crs,
    encode,
    type RenderedImage,
    type SupportedFormat,
} from '../render/index.js';
import type { Cache } from '../cache/index.js';
import { log } from '../log.js';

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

/** Bodies of POST requests (styles, inline GeoJSON included). */
const MAX_BODY_BYTES = 16 * 1024 * 1024;

const isObject = (v: unknown): v is object =>
    v !== null && typeof v === 'object';

/** The query of POST image routes: `?crs=<id>` and the image's `quality`. */
const PostQuery = z.object({
    crs: z.string().optional(),
    quality: number(100),
});

/** GET image routes also take the style's URL. */
const GetQuery = z.object({
    url: z.string({ error: 'url is required' }),
    ...PostQuery.shape,
});

const invalidCrs = { error: 'invalid crs' };

/** The body of POST image routes. The renderer checks the rest of `crs` (400 when invalid). */
const PostBody = z.object(
    {
        style: z.custom<StyleSpecification>(isValidStylejson, {
            error: 'invalid stylejson',
        }),
        crs: z.optional(
            z.object(
                {
                    projjson: z.custom<object>(isObject, invalidCrs),
                    tileMatrixSet: z.optional(
                        z.custom<NonNullable<Crs['tileMatrixSet']>>(
                            isObject,
                            invalidCrs,
                        ),
                    ),
                },
                invalidCrs,
            ),
        ),
    },
    { error: 'invalid stylejson' },
);

/** A number parameter, `fallback` when absent. The renderer checks the range (400 when invalid). */
function number(fallback: number) {
    return z
        .string()
        .optional()
        .transform((v) => Number(v ?? fallback));
}

/**
 * `name.ext` or `name@<n>x.ext` (the retina suffix of Mapbox and TileServer GL: `n` device pixels per
 * CSS pixel, the same area in `n` times the pixels) → name, pixelRatio and ext if supported.
 */
const FileName = z.string().transform((s, ctx) => {
    const [, name = '', n, ext] = s.match(/^(.*?)(?:@(\d+)x)?\.([^.]*)$/) ?? [];
    const pixelRatio = n === undefined ? 1 : Number(n);
    if (!isSupportedFormat(ext)) return fail(ctx, 'invalid format');
    if (pixelRatio < 1) return fail(ctx, 'invalid pixel ratio');
    return { name, pixelRatio, ext };
});

/** Fails a transform with `message`, the text of the 400 (see `initServer`). */
function fail(ctx: z.RefinementCtx, message: string): never {
    ctx.addIssue({ code: 'custom', message });
    return z.NEVER;
}

type RenderInput<P, Q> = {
    stylejson: string | StyleSpecification;
    param: P;
    query: Q;
};

/**
 * `GET path?url=<style URL>` and `POST path` with `{ "style": {...}, "crs"?: {...} }`, both
 * rendering with the validated `param` and `query` of `schema` as an image, in the CRS of the body,
 * or else of `?crs=<id>`, if any.
 */
function imageRoute<P extends { ext: SupportedFormat }, Q extends object>(
    app: Hono,
    path: string,
    schema: { param: z.ZodType<P, unknown>; query: z.ZodType<Q, unknown> },
    {
        cacheControl,
        crs: catalog,
        maxRenders = Number.POSITIVE_INFINITY,
        renders,
    }: RouteOptions & { renders: { count: number } },
    failure: string,
    render: (
        input: RenderInput<P, Q>,
        crs: Crs | undefined,
    ) => Promise<RenderedImage>,
) {
    const handle = async (
        c: Context,
        input: RenderInput<P, Q & z.output<typeof PostQuery>>,
        body?: Crs,
    ) => {
        let crs = body;
        const id = input.query.crs;
        if (crs === undefined && id !== undefined) {
            crs = await catalog?.get(id);
            if (crs === undefined) return c.text('unknown crs', 400);
        }
        // Shed load rather than queue without bound: waiting requests hold memory and sockets, and
        // would answer too late anyway.
        if (renders.count >= maxRenders)
            return c.text('too many renders in progress', 503, {
                'Retry-After': '1',
            });
        renders.count++;
        const { ext } = input.param;
        try {
            const image = await encode(
                await render(input, crs),
                ext,
                input.query.quality,
            );
            const type = ext === 'jpg' ? 'jpeg' : ext;
            const headers: Record<string, string> = {
                'Content-Type': `image/${type}`,
                ...(cacheControl ? { 'Cache-Control': cacheControl } : {}),
            };
            if (c.req.method !== 'GET') return c.body(image, 200, headers);
            // Lets clients and caches revalidate (304 without the image). Hashed here, from the
            // bytes at hand: hono/etag copies and reads the response stream, ~10% of a tile's time.
            headers.ETag = `"${createHash('sha1').update(image).digest('base64url')}"`;
            const match = c.req.header('If-None-Match');
            if (
                match
                    ?.split(',')
                    .some((t) => t.trim().replace(/^W\//, '') === headers.ETag)
            )
                return c.body(null, 304, headers);
            return c.body(image, 200, headers);
        } catch (e) {
            // out-of-range parameters the route does not check itself
            if (e instanceof RangeError) return c.text(e.message, 400);
            log('ERROR', 'render failed', {
                method: c.req.method,
                path: c.req.path,
                error: e,
            });
            return c.text(failure, 500);
        } finally {
            renders.count--;
        }
    };
    app.get(
        path,
        defineHandler({
            param: schema.param,
            query: z.intersection(GetQuery, schema.query),
        })((c, { param, query }) =>
            handle(c, { stylejson: query.url, param, query }),
        ),
    );
    app.post(
        path,
        defineHandler({
            param: schema.param,
            query: z.intersection(PostQuery, schema.query),
            json: PostBody,
        })(
            bodyLimit({
                maxSize: MAX_BODY_BYTES,
                onError: (c) => c.text('request body too large', 413),
            }),
            (c, { param, query, json }) =>
                handle(c, { stylejson: json.style, param, query }, json.crs),
        ),
    );
}

function registerRoutes(app: Hono, routeOptions: RouteOptions) {
    // one count for every image route
    const options = { ...routeOptions, renders: { count: 0 } };
    const chiitiler = new Chiitiler(options);
    // CRS definitions, for clients showing the tiles (MapLibre GL JS's addProjection takes the grid)
    app.get(
        '/crs',
        defineHandler(async () => {
            const { crs } = options;
            if (!crs) return [];
            return await Promise.all(
                crs.ids.map(async (id) => {
                    const projjson = (await crs.get(id))?.projjson;
                    return {
                        id,
                        name: (projjson as { name?: string })?.name ?? id,
                    };
                }),
            );
        }),
    );
    app.get(
        '/crs/:id',
        defineHandler({ param: z.object({ id: z.string() }) })(
            async (c, { param }) =>
                (await options.crs?.get(param.id)) ??
                c.text('unknown crs', 404),
        ),
    );

    imageRoute(
        app,
        '/tiles/:z/:x/:y_ext',
        {
            param: z
                .object({ z: z.string(), x: z.string(), y_ext: FileName })
                .transform(({ z, x, y_ext }) => ({
                    z: Number(z),
                    x: Number(x),
                    y: Number(y_ext.name),
                    ext: y_ext.ext,
                    pixelRatio: y_ext.pixelRatio,
                })),
            query: z.object({ tileSize: number(512), margin: number(0) }),
        },
        options,
        'failed to render tile',
        ({ stylejson, param, query }, crs) => {
            const { z, x, y } = param;
            // a CRS's grid need not be 2^z x 2^z: the renderer checks its tiles
            const n = crs ? Infinity : 2 ** z;
            if (x < 0 || y < 0 || z < 0 || x >= n || y >= n)
                throw new RangeError('invalid xyz');
            const p = { stylejson, ...param, ...query };
            return crs
                ? chiitiler.renderProjectedTile({ ...p, crs })
                : chiitiler.renderTile(p);
        },
    );

    imageRoute(
        app,
        // only clip.<ext> and clip@<n>x.<ext>: other paths are not found
        '/:file{clip(?:@\\d+x)?\\.[^/]*}',
        {
            param: z.object({ file: FileName }).transform((p) => p.file),
            query: z.object({
                // ?bbox=minx,miny,maxx,maxy
                bbox: z
                    .string({ error: 'bbox is required' })
                    .transform((bbox, ctx) => {
                        const [minx, miny, maxx, maxy] = bbox
                            .split(',')
                            .map(Number);
                        if (!(minx < maxx && miny < maxy))
                            return fail(ctx, 'invalid bbox');
                        return [minx, miny, maxx, maxy] as [
                            number,
                            number,
                            number,
                            number,
                        ];
                    }),
                size: number(1024),
            }),
        },
        options,
        'failed to render tile',
        ({ stylejson, param, query }, crs) => {
            const p = { stylejson, ...param, ...query };
            return crs
                ? chiitiler.renderProjectedBbox({ ...p, crs })
                : chiitiler.renderBbox(p);
        },
    );

    imageRoute(
        app,
        '/view/:zoom/:lat/:lon/:bearing/:dimensions_ext',
        {
            param: z
                .object({
                    zoom: z.string(),
                    lat: z.string(),
                    lon: z.string(),
                    bearing: z.string(),
                    dimensions_ext: FileName,
                })
                .transform(({ dimensions_ext: file, ...p }, ctx) => {
                    const [width, height] = file.name.split('x').map(Number);
                    if (Number.isNaN(width) || Number.isNaN(height))
                        return fail(ctx, 'invalid dimensions');
                    const [zoom, lat, lon, bearing] = [
                        p.zoom,
                        p.lat,
                        p.lon,
                        p.bearing,
                    ].map(Number);
                    const within = (v: number, min: number, max: number) =>
                        v >= min && v <= max; // false for NaN
                    if (
                        !within(lat, -90, 90) ||
                        !within(lon, -180, 180) ||
                        !within(zoom, 0, 24) ||
                        !within(bearing, 0, 360)
                    )
                        return fail(ctx, 'invalid view');
                    return {
                        ext: file.ext,
                        pixelRatio: file.pixelRatio,
                        center: [lon, lat] as [number, number],
                        zoom,
                        bearing,
                        width,
                        height,
                    };
                }),
            query: z.object({}),
        },
        options,
        'failed to render static image',
        ({ stylejson, param }, crs) =>
            crs
                ? chiitiler.renderProjectedView({ ...param, stylejson, crs })
                : chiitiler.renderView({ ...param, stylejson }),
    );
}

export { type CrsCatalog, registerRoutes, type RouteOptions };
