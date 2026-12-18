import type { Context } from 'hono';

import { isSupportedFormat } from '../utils.js';
import type { RenderedImage } from '../../render/index.js';
import type { Env } from '../factory.js';
import { respondImage } from './image.js';

type Pixels = Pick<RenderedImage, 'data' | 'width' | 'height'>;

const FORMATS = ['png', 'jpeg', 'webp', 'avif'];
const MAX_LAT = 85.0511287798066;
/** Web Mercator's earth radius (EPSG:3857 meters). */
const R = 6378137;

/**
 * OGC WMS (1.3.0, and GetMap of 1.1.1) of the style at `?url=`, one layer: the whole map.
 * Clients append their parameters to `/wms?url=<style URL>`. Parameter names are case-insensitive.
 * CRSs: EPSG:3857, CRS:84, and the `EPSG-<code>` ids of the server's CRS catalog as `EPSG:<code>`.
 */
async function wms(c: Context<Env>) {
    const q: Record<string, string> = {};
    for (const [k, v] of new URL(c.req.url).searchParams)
        q[k.toLowerCase()] = v;
    if (!q.url) return c.text('url is required', 400);
    switch (q.request?.toLowerCase()) {
        case 'getcapabilities':
            return capabilities(c, q.url);
        case 'getmap':
            return getMap(c, q);
        default:
            return c.text('invalid request', 400);
    }
}

async function getMap(c: Context<Env>, q: Record<string, string>) {
    const box = (q.bbox ?? '').split(',').map(Number);
    const width = Number(q.width);
    const height = Number(q.height);
    const ext =
        q.format
            ?.replace(/^image\//, '')
            .split(';')[0]
            .trim() ?? '';
    if (box.length !== 4 || !box.every(Number.isFinite))
        return c.text('invalid bbox', 400);
    const max = c.var.options.maxSize ?? 4096;
    if (
        ![width, height].every((n) => Number.isInteger(n) && n >= 1 && n <= max)
    )
        return c.text('invalid width or height', 400);
    if (!isSupportedFormat(ext)) return c.text('invalid format', 400);

    const name = (q.crs ?? q.srs ?? '').toUpperCase();
    let [minx, miny, maxx, maxy] = box;
    let crs: string | undefined;
    if (name === 'EPSG:3857' || name === 'EPSG:900913') {
        // meters → degrees: the Mercator renderer takes a lon/lat box
        const lon = (x: number) => (x / R) * (180 / Math.PI);
        const lat = (y: number) =>
            (Math.atan(Math.sinh(y / R)) * 180) / Math.PI;
        [minx, miny, maxx, maxy] = [lon(minx), lat(miny), lon(maxx), lat(maxy)];
    } else if (name === 'CRS:84') {
        crs = 'EPSG-4326';
    } else {
        const code = name.match(/^EPSG:(\d+)$/)?.[1];
        const def = code && (await c.var.options.crs?.get(`EPSG-${code}`));
        if (!def) return c.text('unsupported crs', 400);
        crs = `EPSG-${code}`;
        // 1.3.0 takes the CRS's axis order: north first for EPSG:4326, JGD2011's plane rectangular CSs…
        if ((q.version ?? '1.3.0') === '1.3.0' && axisNorthFirst(def.projjson))
            [minx, miny, maxx, maxy] = [miny, minx, maxy, maxx];
    }
    if (!(minx < maxx && miny < maxy)) return c.text('invalid bbox', 400);

    // The renderer keeps the box's aspect, `size` on the long side: then fit to width × height.
    const size = maxx - minx >= maxy - miny ? width : height;
    const bbox: [number, number, number, number] = [minx, miny, maxx, maxy];
    return respondImage(
        c,
        'failed to render map',
        async (chiitiler, { stylejson }, def) =>
            stretch(
                def
                    ? await chiitiler.renderProjectedBbox({
                          stylejson,
                          bbox,
                          size,
                          crs: def,
                      })
                    : await chiitiler.renderBbox({ stylejson, bbox, size }),
                width,
                height,
            ),
        {
            stylejson: q.url,
            param: { ext },
            query: { crs, quality: Number(q.quality ?? 100) },
        },
    );
}

/** Whether the first axis of a PROJJSON CRS points north (latitude or northing first). */
function axisNorthFirst(projjson: object): boolean {
    const p = projjson as {
        coordinate_system?: { axis?: { direction?: string }[] };
        base_crs?: { coordinate_system?: { axis?: { direction?: string }[] } };
    };
    const cs = p.coordinate_system ?? p.base_crs?.coordinate_system;
    return cs?.axis?.[0]?.direction === 'north';
}

/**
 * `image` resampled (nearest neighbor) to exactly `width` × `height`: off by a rounding pixel when the
 * client kept the box's aspect, stretched as WMS asks when it did not.
 */
function stretch(image: Pixels, width: number, height: number): Pixels {
    if (image.width === width && image.height === height) return image;
    const src = new Uint32Array(
        image.data.byteOffset % 4
            ? image.data.slice().buffer
            : image.data.buffer,
        image.data.byteOffset % 4 ? 0 : image.data.byteOffset,
        image.width * image.height,
    );
    const out = new Uint32Array(width * height);
    for (let y = 0; y < height; y++) {
        const row =
            Math.floor(((y + 0.5) * image.height) / height) * image.width;
        for (let x = 0; x < width; x++)
            out[y * width + x] =
                src[row + Math.floor(((x + 0.5) * image.width) / width)];
    }
    return { data: new Uint8Array(out.buffer), width, height };
}

const xml = (s: string) =>
    s.replace(
        /[&<>"]/g,
        (ch) =>
            ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch] ??
            ch,
    );

async function capabilities(c: Context<Env>, url: string) {
    const { crs, maxSize = 4096 } = c.var.options;
    // ponytail: the request's own origin; behind a proxy that rewrites the host, it is the inner one.
    const href = xml(
        `${new URL(c.req.url).origin}/wms?url=${encodeURIComponent(url)}&`,
    );
    const resource = `<DCPType><HTTP><Get><OnlineResource xlink:type="simple" xlink:href="${href}"/></Get></HTTP></DCPType>`;
    const crsList = [
        'EPSG:3857',
        'CRS:84',
        ...(crs?.ids ?? [])
            .filter((id) => /^EPSG-\d+$/.test(id))
            .map((id) => id.replace('-', ':')),
    ];
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<WMS_Capabilities version="1.3.0" xmlns="http://www.opengis.net/wms" xmlns:xlink="http://www.w3.org/1999/xlink">
<Service><Name>WMS</Name><Title>chiitiler</Title><OnlineResource xlink:type="simple" xlink:href="${href}"/><MaxWidth>${maxSize}</MaxWidth><MaxHeight>${maxSize}</MaxHeight></Service>
<Capability>
<Request>
<GetCapabilities><Format>text/xml</Format>${resource}</GetCapabilities>
<GetMap>${FORMATS.map((f) => `<Format>image/${f}</Format>`).join('')}${resource}</GetMap>
</Request>
<Exception><Format>XML</Format></Exception>
<Layer queryable="0"><Name>map</Name><Title>map</Title>
${crsList.map((id) => `<CRS>${id}</CRS>`).join('')}
<EX_GeographicBoundingBox><westBoundLongitude>-180</westBoundLongitude><eastBoundLongitude>180</eastBoundLongitude><southBoundLatitude>${-MAX_LAT}</southBoundLatitude><northBoundLatitude>${MAX_LAT}</northBoundLatitude></EX_GeographicBoundingBox>
</Layer>
</Capability>
</WMS_Capabilities>`;
    return c.body(body, 200, { 'Content-Type': 'text/xml; charset=utf-8' });
}

export { wms };
