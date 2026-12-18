import type {
    FillExtrusionLayerSpecification,
    FillLayerSpecification,
    LayerSpecification,
    StyleSpecification,
} from '@maplibre/maplibre-gl-style-spec';

import { createRequire } from 'node:module';
import process from 'node:process';
import {
    type Crs,
    type LngLatBox,
    MapRenderer as NativeMapRenderer,
    type ProjectedRenderer,
    type RenderedImage as NativeImage,
    type Tile,
    type View,
} from '@ml2drender/node';

export type { Crs, LngLatBox, Tile, View };

export interface RenderedImage {
    width: number;
    height: number;
    /** Row-major, 8-bit RGBA pixels. */
    data: Uint8Array<ArrayBuffer>;
    /** Encoders run on libuv's thread pool. */
    toPng(): Promise<Uint8Array<ArrayBuffer>>;
    /**
     * Lossy at `quality` below 100 (alpha stays lossless) with `@napi-rs/image` installed;
     * lossless otherwise.
     */
    toWebp(quality: number): Promise<Uint8Array<ArrayBuffer>>;
    /** `quality` 1–100, flattened over black. */
    toJpeg(quality: number): Promise<Uint8Array<ArrayBuffer>>;
    /** `quality` 0–100, full (4:4:4) chroma. Throws without `@napi-rs/image`. */
    toAvif(quality: number): Promise<Uint8Array<ArrayBuffer>>;
}

/** Style Spec layers supported by the 2D renderer. */
export type StyleLayer = Exclude<
    LayerSpecification,
    FillExtrusionLayerSpecification
>;
export type FillExtrusionLayer = FillExtrusionLayerSpecification;

export interface InitOptions {
    /** Load complete resource bytes, or null for a missing resource (HTTP 404). Other failures must reject. */
    loadResource: (url: string) => Promise<Uint8Array | null>;
    /**
     * Decoded resources (tiles and their layer geometry, sprites, glyphs) are kept inside the
     * renderer and reused by later renders; the first render ttlMs or more after they started
     * being kept drops them. 0 disables reuse, Infinity never expires. Default: 5 minutes.
     */
    cache?: { ttlMs?: number };
    /**
     * Native renderers (each with its own decoded resources) that draw overlapping renders in
     * parallel on libuv's thread pool. Default: 1.
     */
    concurrency?: number;
    /** Replace each fill-extrusion layer. Defaults to a fill preserving its 2D appearance. */
    transformFillExtrusion?: (layer: FillExtrusionLayer) => StyleLayer;
}

type NativeOptions = Parameters<typeof NativeMapRenderer.init>[1];

/** A renderer shared by overlapping renders (they take turns on it). */
interface Core {
    renderer: Promise<NativeMapRenderer>;
    active: number;
}

const SUPPORTED_LAYERS = new Set<string>([
    'background',
    'fill',
    'line',
    'circle',
    'raster',
    'symbol',
    'hillshade',
    'color-relief',
    'heatmap',
] satisfies StyleLayer['type'][]);

const MAX_LAT = 85.0511287798066;

function fitLngLat({
    bbox: [west, south, east, north],
    size,
    pixelRatio,
    margin,
}: LngLatBox): View {
    if (!Number.isInteger(size) || size < 1 || size > 0xffffffff)
        throw new RangeError('size must be a positive uint32 integer');
    if (east < west) east += 360;
    [south, north] = [south, north].map((lat) =>
        Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)),
    );
    if (!(east > west && north > south))
        throw new RangeError(
            'bbox must be [west, south, east, north] with a non-empty area',
        );
    // Web Mercator y in world units (0 at the north edge, 1 at the south edge).
    const my = (lat: number) =>
        (1 -
            Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / Math.PI) /
        2;
    const [y0, y1] = [my(north), my(south)];
    const [dx, dy] = [(east - west) / 360, y1 - y0];
    // CSS pixels per world: the long side spans `size`.
    const scale = size / Math.max(dx, dy);
    const lng = (west + east) / 2;
    return {
        center: [
            lng > 180 ? lng - 360 : lng,
            (Math.atan(Math.sinh(Math.PI * (1 - (y0 + y1)))) * 180) / Math.PI,
        ],
        zoom: Math.log2(scale / 512),
        // The long side is `size`; the short one is rounded up (as chiitiler 1.x did).
        width: dx >= dy ? size : Math.max(1, Math.ceil((dx / dy) * size)),
        height: dx >= dy ? Math.max(1, Math.ceil((dy / dx) * size)) : size,
        pixelRatio,
        margin,
    };
}

function flattenFillExtrusion(
    layer: FillExtrusionLayer,
): FillLayerSpecification {
    const { type, paint, layout, ...base } = layer;
    // Shared paint properties have the same defaults; leaving absent values unset
    // preserves them without duplicating Style Spec defaults. Expressions stay intact.
    return {
        ...base,
        type: 'fill',
        layout: { visibility: layout?.visibility },
        paint: {
            'fill-color': paint?.['fill-extrusion-color'],
            'fill-opacity': paint?.['fill-extrusion-opacity'],
            'fill-pattern': paint?.['fill-extrusion-pattern'],
            'fill-translate': paint?.['fill-extrusion-translate'],
            'fill-translate-anchor': paint?.['fill-extrusion-translate-anchor'],
            'fill-color-transition': paint?.['fill-extrusion-color-transition'],
            'fill-opacity-transition':
                paint?.['fill-extrusion-opacity-transition'],
            'fill-pattern-transition':
                paint?.['fill-extrusion-pattern-transition'],
            'fill-translate-transition':
                paint?.['fill-extrusion-translate-transition'],
        },
    };
}

function prepareStyle(
    style: StyleSpecification,
    transform: NonNullable<
        InitOptions['transformFillExtrusion']
    > = flattenFillExtrusion,
): StyleSpecification {
    if (!style || typeof style !== 'object' || !Array.isArray(style.layers)) {
        throw new Error('Style must contain a layers array');
    }
    const layers = style.layers.map((layer: unknown) => {
        if (
            !layer ||
            typeof layer !== 'object' ||
            !('type' in layer) ||
            layer.type !== 'fill-extrusion'
        )
            return layer;
        const replacement = transform(layer as FillExtrusionLayer);
        if (
            !replacement ||
            typeof replacement.id !== 'string' ||
            !SUPPORTED_LAYERS.has(replacement.type)
        ) {
            throw new Error(
                `Invalid replacement for fill-extrusion layer ${'id' in layer ? String(layer.id) : ''}`,
            );
        }
        return replacement;
    });
    return { ...style, layers } as StyleSpecification;
}

/** Render a MapLibre Style as a static 2D RGBA image with the Node-API renderer. */
export class MapRenderer {
    /** Renderers in use, at most `concurrency`. */
    private cores: Core[] = [];

    private constructor(
        private readonly style: StyleSpecification,
        private readonly options: NativeOptions,
        private readonly concurrency: number,
    ) {}

    /** Snapshot a style object. Resource URLs are passed to `loadResource` as written. */
    static async init(
        style: StyleSpecification,
        { concurrency = 1, transformFillExtrusion, ...rest }: InitOptions,
    ): Promise<MapRenderer> {
        // Loaders return ArrayBuffer-backed bytes; chiitiler's protocols are only typed Uint8Array.
        const options = rest as NativeOptions;
        if (!Number.isInteger(concurrency) || concurrency < 1)
            throw new RangeError('concurrency must be a positive integer');
        const prepared = prepareStyle(style, transformFillExtrusion);
        // The first renderer checks the options (cache.ttlMs) up front.
        const first = await NativeMapRenderer.init(prepared, options);
        const renderer = new MapRenderer(prepared, options, concurrency);
        renderer.cores.push({ renderer: Promise.resolve(first), active: 0 });
        return renderer;
    }

    /** Fetch required resources and return a new RGBA image of a Web Mercator camera. */
    renderView(view: View): Promise<RenderedImage> {
        return this.draw((r) => r.renderView(view));
    }

    /** `renderView` of an XYZ tile of the Web Mercator grid, labels placed so that tiles join. */
    renderTile(tile: Tile): Promise<RenderedImage> {
        return this.draw((r) => r.renderTile(tile));
    }

    /** `renderView` of a longitude/latitude box, `box.size` CSS pixels on the long side. */
    render(box: LngLatBox): Promise<RenderedImage> {
        // Not the addon's `render`, which rounds the short side to nearest.
        return this.renderView(fitLngLat(box));
    }

    /**
     * Render in `crs`: a box in CRS units (easting first, y up), a tile of its grid, or a camera
     * (center in degrees, zoom of its grid). Invalid CRSs, grids and tiles reject with a `RangeError`.
     */
    renderProjected(
        crs: Crs,
        target: { tile: Tile } | { box: LngLatBox } | { view: View },
    ): Promise<RenderedImage> {
        return this.draw((r) =>
            drawProjected(r, crs, (p) =>
                'tile' in target
                    ? p.renderTile(target.tile)
                    : 'box' in target
                      ? p.render(target.box)
                      : p.renderView(target.view),
            ),
        );
    }

    private async draw(
        render: (renderer: NativeMapRenderer) => Promise<NativeImage>,
    ): Promise<RenderedImage> {
        const core = this.acquire();
        try {
            const { data, width } = await render(await core.renderer);
            return image(
                new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
                width,
            );
        } finally {
            core.active--;
        }
    }

    /** The least busy renderer, a new one while all are busy and fewer than `concurrency` exist. */
    private acquire(): Core {
        let core = this.cores.reduce((best, c) =>
            c.active < best.active ? c : best,
        );
        if (core.active > 0 && this.cores.length < this.concurrency) {
            core = {
                renderer: NativeMapRenderer.init(this.style, this.options),
                active: 0,
            };
            this.cores.push(core);
        }
        core.active++;
        return core;
    }
}

/** `render` in `crs`; errors of its CRS, grid or tile ("unsupported: …" from the addon) as `RangeError`s. */
async function drawProjected(
    renderer: NativeMapRenderer,
    crs: Crs,
    render: (r: ProjectedRenderer) => Promise<NativeImage>,
): Promise<NativeImage> {
    try {
        return await render(renderer.projected(crs));
    } catch (error) {
        if (
            error instanceof TypeError ||
            (error instanceof Error && error.message.startsWith('unsupported:'))
        )
            throw new RangeError(error.message);
        throw error;
    }
}

// ponytail: the addon's encoders, which @ml2drender/node 1.0 does not export on their own (only
// on rendered images): `encode` needs them for any RGBA. Import them once ml2drender exports them.
const binding: {
    encodePng(rgba: Uint8Array, width: number, height: number): Promise<Bytes>;
    encodeWebp(rgba: Uint8Array, width: number, height: number): Promise<Bytes>;
    encodeJpeg(
        rgba: Uint8Array,
        width: number,
        height: number,
        quality: number,
    ): Promise<Bytes>;
} = createRequire(createRequire(import.meta.url).resolve('@ml2drender/node'))(
    `@ml2drender/node-${process.platform}-${process.arch}${process.platform === 'linux' ? '-gnu' : ''}`,
);

type Bytes = Uint8Array<ArrayBuffer>;

type NapiImage = typeof import('@napi-rs/image');
let napiImage: Promise<NapiImage | null> | undefined;
/** `@napi-rs/image`, for lossy WebP and AVIF: loaded on first use, null if it can't be (no addon for the platform). */
function loadNapiImage(): Promise<NapiImage | null> {
    napiImage ??= import('@napi-rs/image').catch(() => null);
    return napiImage;
}
let warnedLossless = false;

function checkQuality(quality: number): void {
    if (!Number.isFinite(quality))
        throw new RangeError('quality must be finite');
}

/** `width` device pixels wide; the height follows from the bytes (tiles of a grid need not be square). */
export function image(data: Bytes, width: number): RenderedImage {
    const height = data.length / 4 / width;
    return {
        width,
        height,
        data,
        toPng: () => binding.encodePng(data, width, height),
        toWebp: async (quality) => {
            checkQuality(quality);
            const napi = quality < 100 ? await loadNapiImage() : null;
            if (!napi) {
                if (quality < 100 && !warnedLossless) {
                    warnedLossless = true;
                    console.warn(
                        'lossy WebP needs @napi-rs/image: install it. Encoding lossless WebP instead.',
                    );
                }
                return binding.encodeWebp(data, width, height);
            }
            const webp = await napi.Transformer.fromRgbaPixels(
                data,
                width,
                height,
            ).webp(Math.max(0, quality));
            return webp as Bytes;
        },
        toJpeg: async (quality) => {
            checkQuality(quality);
            const q = Math.min(100, Math.max(1, Math.round(quality)));
            return binding.encodeJpeg(data, width, height, q);
        },
        toAvif: async (quality) => {
            checkQuality(quality);
            const napi = await loadNapiImage();
            if (!napi) throw new Error('AVIF needs @napi-rs/image: install it');
            // rav1e's fastest preset: the default (4) takes 20–30 times longer for a 20% smaller
            // tile. Full chroma (the default): unlike lossy WebP's 4:2:0, it keeps thin colored
            // lines sharp, and beats WebP at the same size from mid quality on. One thread, as
            // encodes already run in parallel on libuv's thread pool.
            const avif = await napi.Transformer.fromRgbaPixels(
                data,
                width,
                height,
            ).avif({
                quality: Math.min(100, Math.max(0, quality)),
                speed: 10,
                threads: 1,
            });
            return avif as Bytes;
        },
    };
}
