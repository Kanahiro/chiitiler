import { readdir, readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StyleSpecification } from '@maplibre/maplibre-gl-style-spec';

import { Chiitiler, encode } from './index.js';
import { MapRenderer } from './ml2drender.js';
import type { Cache } from '../cache/index.js';
import type { Protocols } from '../source/index.js';

const PNG = [0x89, 0x50, 0x4e, 0x47];

const circles = (tiles: string): StyleSpecification => ({
    version: 8,
    sources: { dir: { type: 'vector', tiles: [tiles], maxzoom: 6 } },
    layers: [
        {
            id: 'dir',
            type: 'circle',
            source: 'dir',
            'source-layer': 'P2921',
        },
    ],
});

const tile = (path: string) =>
    readFile(`localdata/tiles/${path}`).then(
        (b) => new Uint8Array(b),
        () => null,
    );

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('library resources', () => {
    it('reads the style and its tiles through custom protocols', async () => {
        const urls: string[] = [];
        const protocols: Protocols = {
            test: async (url) => {
                urls.push(url);
                if (url === 'test://style.json')
                    return new TextEncoder().encode(
                        JSON.stringify(circles('test://tiles/{z}/{x}/{y}.pbf')),
                    );
                return tile(url.replace('test://tiles/', ''));
            },
        };
        const chiitiler = new Chiitiler({
            cache: { get: async () => undefined, set: async () => {} },
            protocols,
        });
        const image = await chiitiler.renderTile({
            stylejson: 'test://style.json',
            z: 5,
            x: 28,
            y: 12,
            tileSize: 256,
            margin: 0,
        });
        expect([...(await image.toPng()).slice(0, 4)]).toEqual(PNG);
        expect(urls[0]).toBe('test://style.json');
        expect(urls).toContain('test://tiles/4/14/6.pbf');
    });

    it('keeps http sources in a cache of your own', async () => {
        const fetch = vi.fn(async (url: string) => {
            const bytes = await tile(url.replace('https://tiles.test/', ''));
            return bytes === null
                ? new Response(null, { status: 404 })
                : new Response(bytes);
        });
        vi.stubGlobal('fetch', fetch);
        const store = new Map<string, Uint8Array>();
        const cache: Cache = {
            get: async (key) => store.get(key),
            set: async (key, value) => {
                store.set(key, value);
            },
        };
        const style = circles('https://tiles.test/{z}/{x}/{y}.pbf');
        const chiitiler = new Chiitiler({ cache });
        const render = (stylejson: StyleSpecification) =>
            chiitiler.renderTile({
                stylejson,
                z: 5,
                x: 28,
                y: 12,
                tileSize: 256,
                margin: 0,
            });
        await render(style);
        const url = 'https://tiles.test/4/14/6.pbf';
        expect(store.get(url)?.length).toBeGreaterThan(0);
        const fetched = fetch.mock.calls.length;

        // another style: a new renderer, which reads the tile from the cache
        await render({
            ...style,
            layers: [{ id: 'bg', type: 'background' }, ...style.layers],
        });
        expect(fetch.mock.calls.length).toBe(fetched);
    });

    it('sizes clips like 1.x: the long side is `size`, the short one rounded up', async () => {
        const chiitiler = new Chiitiler({
            cache: { get: async () => undefined, set: async () => {} },
        });
        const size = async (n: number) => {
            const image = await chiitiler.renderBbox({
                stylejson: { version: 8, sources: {}, layers: [] },
                bbox: [100, 30, 150, 60],
                size: n,
            });
            expect(image.data.length).toBe(image.width * image.height * 4);
            return [image.width, image.height];
        };
        expect(await size(1024)).toEqual([1024, 901]);
        expect(await size(512)).toEqual([512, 451]);
    });
});

describe('formats', () => {
    it('encodes WebP lossy below quality 100 and lossless at 100, and AVIF', async () => {
        const chiitiler = new Chiitiler({
            cache: { get: async () => undefined, set: async () => {} },
            protocols: {
                test: async (url) =>
                    url === 'test://style.json'
                        ? new TextEncoder().encode(
                              JSON.stringify(
                                  circles('test://tiles/{z}/{x}/{y}.pbf'),
                              ),
                          )
                        : tile(url.replace('test://tiles/', '')),
            },
        });
        const image = await chiitiler.renderTile({
            stylejson: 'test://style.json',
            z: 5,
            x: 28,
            y: 12,
            tileSize: 256,
            margin: 0,
        });
        const fourcc = async (quality: number) =>
            new TextDecoder().decode(
                (await image.toWebp(quality)).slice(8, 16),
            );
        // A transparent tile: lossy WebP keeps its alpha in the extended format.
        expect(await fourcc(80)).toBe('WEBPVP8X');
        expect(await fourcc(100)).toBe('WEBPVP8L');
        const avif = await image.toAvif(60);
        expect(new TextDecoder().decode(avif.slice(4, 12))).toBe('ftypavif');
    });
});

describe('encode', () => {
    it('encodes edited or new RGBA pixels, and rejects a size the bytes do not have', async () => {
        const data = new Uint8Array(3 * 2 * 4).fill(255);
        const png = await encode({ data, width: 3, height: 2 }, 'png');
        expect([...png.slice(0, 4)]).toEqual(PNG);
        const view = new DataView(png.buffer, png.byteOffset);
        expect([view.getUint32(16), view.getUint32(20)]).toEqual([3, 2]);
        const jpeg = await encode({ data, width: 3, height: 2 }, 'jpg', 80);
        expect([...jpeg.slice(0, 2)]).toEqual([0xff, 0xd8]);
        await expect(
            encode({ data, width: 2, height: 2 }, 'png'),
        ).rejects.toThrow(RangeError);
    });
});

describe('preset CRSs', () => {
    it('renders a tile in each CRS of crs/', async () => {
        const chiitiler = new Chiitiler({
            cache: { get: async () => undefined, set: async () => {} },
        });
        const style: StyleSpecification = {
            version: 8,
            sources: {},
            layers: [{ id: 'bg', type: 'background' }],
        };
        const files = await readdir('crs');
        expect(files.length).toBeGreaterThan(0);
        for (const file of files) {
            const crs = JSON.parse(await readFile(`crs/${file}`, 'utf8'));
            const image = await chiitiler.renderProjectedTile({
                stylejson: style,
                crs,
                z: 0,
                x: 0,
                y: 0,
                tileSize: 64,
                margin: 0,
            });
            expect([...(await image.toPng()).slice(0, 4)], file).toEqual(PNG);
        }
    });
});

describe('cache writes', () => {
    it('a cache that rejects writes costs a warning, not the process', async () => {
        const body = await tile('5/28/12.pbf');
        vi.stubGlobal('fetch', async () => new Response(body));
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const chiitiler = new Chiitiler({
            cache: {
                get: async () => undefined,
                set: async () => {
                    throw new Error('cache down');
                },
            },
        });
        await chiitiler.renderTile({
            stylejson: circles('https://example.com/{z}/{x}/{y}.pbf'),
            z: 5,
            x: 28,
            y: 12,
            tileSize: 256,
            margin: 0,
        });
        // the write is not awaited by the source: let it settle
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(error).toHaveBeenCalledWith(
            expect.stringContaining('cache write failed'),
        );
        error.mockRestore();
    });
});

describe('renderers', () => {
    const background = JSON.stringify({
        version: 8,
        sources: {},
        layers: [{ id: 'bg', type: 'background' }],
    });
    const render = (chiitiler: Chiitiler, stylejson: string) =>
        chiitiler.renderTile({
            stylejson,
            z: 0,
            x: 0,
            y: 0,
            tileSize: 256,
            margin: 0,
        });

    it('concurrent requests for a URL style share one renderer', async () => {
        const init = vi.spyOn(MapRenderer, 'init');
        const chiitiler = new Chiitiler({
            cache: { get: async () => undefined, set: async () => {} },
            protocols: {
                test: async () => new TextEncoder().encode(background),
            },
        });
        await Promise.all(
            Array.from({ length: 12 }, () =>
                render(chiitiler, 'test://a.json'),
            ),
        );
        expect(init).toHaveBeenCalledTimes(1);
        init.mockRestore();
    });

    it('a URL style read again, unchanged, keeps its renderer', async () => {
        const init = vi.spyOn(MapRenderer, 'init');
        const chiitiler = new Chiitiler({
            cache: { get: async () => undefined, set: async () => {} },
            protocols: {
                test: async () => new TextEncoder().encode(background),
            },
        });
        // more URLs than the style LRU keeps: each is read again on its second round
        const urls = Array.from({ length: 6 }, (_, i) => `test://${i}.json`);
        for (const round of [1, 2])
            for (const url of urls) await render(chiitiler, url);
        expect(init).toHaveBeenCalledTimes(1);
        init.mockRestore();
    });
});

describe('errors', () => {
    const none = { get: async () => undefined, set: async () => {} };
    const tile = { z: 0, x: 0, y: 0, tileSize: 64, margin: 0 };

    it('a failing resource is not a bad request, even in a CRS', async () => {
        const chiitiler = new Chiitiler({
            cache: none,
            protocols: {
                // undici throws TypeError('terminated') when a body breaks off
                test: async () => {
                    throw new TypeError('terminated');
                },
            },
        });
        const crs = JSON.parse(await readFile('crs/EPSG-3031.json', 'utf8'));
        const error = await chiitiler
            .renderProjectedTile({
                stylejson: circles('test://{z}/{x}/{y}.pbf'),
                crs,
                ...tile,
            })
            .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(RangeError);
    });

    it('skipFailedResources renders without a failing resource, then loads it again', async () => {
        let fail = true;
        const read = async (url: string) =>
            new Uint8Array(
                await readFile(`localdata/tiles/${url.split('://')[1]}`),
            );
        const chiitiler = new Chiitiler({
            cache: none,
            skipFailedResources: true,
            protocols: {
                ok: async (url) =>
                    url === 'ok://tilejson'
                        ? new TextEncoder().encode(
                              JSON.stringify({
                                  tiles: ['bad://{z}/{x}/{y}.pbf'],
                                  maxzoom: 6,
                              }),
                          )
                        : read(url),
                bad: async (url) => {
                    if (fail) throw new Error('upstream error 503');
                    return read(url);
                },
            },
        });
        const render = (...schemes: string[]) => {
            const style = circles('');
            style.sources = {};
            style.layers = schemes.map((scheme) => {
                style.sources[scheme] = {
                    type: 'vector',
                    tiles: [`${scheme}://{z}/{x}/{y}.pbf`],
                    maxzoom: 6,
                };
                return { ...style.layers[0], id: scheme, source: scheme };
            }) as StyleSpecification['layers'];
            return chiitiler.renderTile({ stylejson: style, ...tile });
        };
        // nothing to draw: an outage, not a map with holes
        await expect(render('bad')).rejects.toThrow('nothing to draw');
        expect((await render('ok', 'bad')).partial).toBe(true);
        // a TileJSON is no data: its tiles failing leave nothing to draw
        const tileJson = circles('');
        tileJson.sources = {
            dir: { type: 'vector', url: 'ok://tilejson' },
        };
        await expect(
            chiitiler.renderTile({ stylejson: tileJson, ...tile }),
        ).rejects.toThrow('nothing to draw');
        // inline GeoJSON is always there to draw
        const inline = circles('bad://{z}/{x}/{y}.pbf');
        inline.sources.inline = {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] },
        };
        expect(
            (await chiitiler.renderTile({ stylejson: inline, ...tile }))
                .partial,
        ).toBe(true);
        fail = false;
        expect((await render('ok', 'bad')).partial).toBe(false);
    });
});

describe('margin', () => {
    it('is per side: the image with its margins must fit maxSize', async () => {
        const chiitiler = new Chiitiler({
            cache: { get: async () => undefined, set: async () => {} },
            maxSize: 100,
        });
        const style: StyleSpecification = {
            version: 8,
            sources: {},
            layers: [{ id: 'bg', type: 'background' }],
        };
        const render = (tileSize: number) =>
            chiitiler.renderTile({
                stylejson: style,
                z: 0,
                x: 0,
                y: 0,
                tileSize,
                margin: 5,
            });
        expect((await render(90)).width).toBe(90); // 5 + 90 + 5, cropped
        await expect(render(91)).rejects.toBeInstanceOf(RangeError);
    });
});
