import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, it, expect, vi } from 'vitest';
import sizeOf from 'image-size';
import { Transformer } from '@napi-rs/image';

import { initServer } from './index.js';
import * as cache from '../cache/index.js';
import type { Crs } from '../render/index.js';

describe('initServer', () => {
    it('init', async () => {
        const { app } = await initServer({
            port: 8989,
            cache: cache.noneCache(),
            debug: false,
        });
        const res = await app.request('/health');
        expect(res.status).toBe(200);
        expect(await res.text()).toBe('OK');

        const debug = await app.request('/debug');
        expect(debug.status).toBe(404);

        const editor = await app.request('/editor');
        expect(editor.status).toBe(404);
    });

    it('init with debug', async () => {
        const { app } = await initServer({
            port: 8989,
            cache: cache.noneCache(),
            debug: true,
        });
        const res = await app.request('/health');
        expect(res.status).toBe(200);
        expect(await res.text()).toBe('OK');

        const debug = await app.request('/debug');
        expect(debug.status).toBe(200);

        const editor = await app.request('/editor');
        expect(editor.status).toBe(200);

        // the url is the requester's: it must not end the string or the script
        const url = "x';alert(1);//</script><script>alert(2)//";
        const page = await (
            await app.request(`/debug?url=${encodeURIComponent(url)}`)
        ).text();
        expect(page).not.toContain("x';alert");
        expect(page).not.toContain('</script><script>alert');
    });

    it('tiles', async () => {
        const { app } = await initServer({
            port: 8989,
            cache: cache.noneCache(),
            debug: false,
        });

        const res = await app.request('/tiles/0/0/0.png');
        expect(res.status).toBe(400);
        expect(await res.text()).toBe('url is required');

        const res2 = await app.request(
            '/tiles/0/0/0.gif?url=file://localdata/style.json',
        );
        expect(res2.status).toBe(400);
        expect(await res2.text()).toBe('invalid format');

        const res3 = await app.request(
            '/tiles/0/10/0.webp?url=file://localdata/style.json',
        );
        expect(res3.status).toBe(400);
        expect(await res3.text()).toBe('invalid xyz');

        // rendering will be tested in integration test
    });

    it('bbox', async () => {
        const { app } = await initServer({
            port: 8989,
            cache: cache.noneCache(),
            debug: false,
        });

        const res = await app.request('/clip.png?bbox=0,1,2,3');
        expect(res.status).toBe(400);
        expect(await res.text()).toBe('url is required');

        const res2 = await app.request(
            '/clip.gif?bbox=0,1,2,3&url=file://localdata/style.json',
        );
        expect(res2.status).toBe(400); // invalid format will not be handled in /clip

        const res3 = await app.request(
            'clip.png?bbox=0,0,0,0&url=file://localdata/style.json',
        );
        expect(res3.status).toBe(400);
        expect(await res3.text()).toBe('invalid bbox');

        // rendering will be tested in integration test
    });

    it('POST with missing or invalid body returns 400', async () => {
        const { app } = await initServer({
            port: 8989,
            cache: cache.noneCache(),
            debug: false,
        });

        const jsonPost = (path: string, body: string) =>
            app.request(path, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body,
            });

        for (const path of [
            '/tiles/0/0/0.png',
            '/clip.png?bbox=0,1,2,3',
            '/view/10/67.89/123.45/0/1024x1024.png',
        ]) {
            // empty object body - missing style key
            const res1 = await jsonPost(path, '{}');
            expect(res1.status).toBe(400);
            expect(await res1.text()).toBe('invalid stylejson');

            // malformed JSON body
            const res2 = await jsonPost(path, 'not-json');
            expect(res2.status).toBe(400);
            expect(await res2.text()).toBe('Malformed JSON in request body');

            // null style
            const res3 = await jsonPost(path, '{"style":null}');
            expect(res3.status).toBe(400);
            expect(await res3.text()).toBe('invalid stylejson');

            const style = '{"version":8,"sources":{},"layers":[]}';
            for (const crs of [
                '5',
                'null',
                '{}',
                '{"projjson":"EPSG:3857"}',
                '{"projjson":{},"tileMatrixSet":null}',
            ]) {
                const res = await jsonPost(
                    path,
                    `{"style":${style},"crs":${crs}}`,
                );
                expect(res.status).toBe(400);
                expect(await res.text()).toBe('invalid crs');
            }

            // a body without Content-Type: application/json is not read
            const res5 = await app.request(path, {
                method: 'POST',
                body: `{"style":${style}}`,
            });
            expect(res5.status).toBe(400);
            expect(await res5.text()).toBe('invalid stylejson');

            // an invalid style is reported before an invalid crs
            const res4 = await jsonPost(path, '{"style":1,"crs":5}');
            expect(await res4.text()).toBe('invalid stylejson');
        }
    });

    it('view', async () => {
        const { app } = await initServer({
            port: 8989,
            cache: cache.noneCache(),
            debug: false,
        });

        const res = await app.request('/view/10/67.89/123.45/0/1024x1024.png');
        expect(res.status).toBe(400);
        expect(await res.text()).toBe('url is required');

        const res2 = await app.request(
            '/view/10/67.89/123.45/0/1024x1024.gif?url=file://localdata/style.json',
        );
        expect(res2.status).toBe(400);
        expect(await res2.text()).toBe('invalid format');

        const res3 = await app.request(
            '/view/10/67.89/1234.5/0/1024x1024.png?url=file://localdata/style.json',
        );
        expect(res3.status).toBe(400);
        expect(await res3.text()).toBe('invalid view');

        const res4 = await app.request(
            '/view/10/67.89/123.45/0/1024xno.png?url=file://localdata/style.json',
        );
        expect(res4.status).toBe(400);
        expect(await res4.text()).toBe('invalid dimensions');
    });

    it('renders an inline style', async () => {
        const { app } = await initServer({
            port: 8989,
            cache: cache.noneCache(),
            debug: false,
        });
        const style = {
            version: 8,
            sources: {},
            layers: [
                {
                    id: 'bg',
                    type: 'background',
                    paint: { 'background-color': '#ff0000' },
                },
            ],
        };
        for (const [path, type, magic] of [
            ['/tiles/1/0/0.png?tileSize=256', 'image/png', [0x89, 0x50]],
            ['/tiles/1/0/0.jpg', 'image/jpeg', [0xff, 0xd8]],
            ['/clip.webp?bbox=0,0,10,10&size=64', 'image/webp', [0x52, 0x49]],
            ['/tiles/1/0/0.avif?quality=60', 'image/avif', [0x00, 0x00]],
            ['/view/2/0/0/30/64x32.png', 'image/png', [0x89, 0x50]],
        ] as const) {
            const res = await app.request(path, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ style }),
            });
            expect(res.status, path).toBe(200);
            expect(res.headers.get('content-type')).toBe(type);
            const bytes = new Uint8Array(await res.arrayBuffer());
            expect([...bytes.slice(0, 2)]).toEqual(magic);
        }
    });

    it('renders @<n>x images in n times the pixels', async () => {
        const { app } = initServer({
            port: 8989,
            cache: cache.noneCache(),
            debug: false,
            maxSize: 1024,
        });
        const style = { version: 8, sources: {}, layers: [] };
        const post = (path: string) =>
            app.request(path, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ style }),
            });
        for (const [path, width, height] of [
            ['/tiles/1/0/0.png?tileSize=256', 256, 256],
            ['/tiles/1/0/0@2x.png?tileSize=256', 512, 512],
            ['/tiles/1/0/0@3x.webp?tileSize=256&margin=10', 768, 768],
            ['/tiles/1/0/0@2x.jpg', 1024, 1024],
            ['/clip@2x.png?bbox=0,0,10,5&size=64', 128, 66], // 1x: 64x33
            ['/view/2/0/0/30/64x32@2x.png', 128, 64],
        ] as const) {
            const res = await post(path);
            expect(res.status, path).toBe(200);
            const bytes = new Uint8Array(await res.arrayBuffer());
            expect(sizeOf(bytes), path).toMatchObject({ width, height });
        }
        for (const [path, message] of [
            ['/tiles/1/0/0@0x.png', 'invalid pixel ratio'],
            ['/tiles/1/0/0@2x.gif', 'invalid format'],
            ['/view/2/0/0/30/64x32@0x.png', 'invalid pixel ratio'],
            // maxSize counts device pixels
            ['/tiles/1/0/0@3x.png', 'image sides must be at most 1024 px'],
            [
                '/tiles/1/0/0@2x.png?margin=2',
                'image sides must be at most 1024 px',
            ],
            [
                '/clip@2x.png?bbox=0,0,1,1&size=513',
                'image sides must be at most 1024 px',
            ],
        ] as const) {
            const res = await post(path);
            expect(res.status, path).toBe(400);
            expect(await res.text(), path).toBe(message);
        }
        expect((await post('/clip@2x.gif')).status).toBe(400);
        expect((await post('/clipx@2x.png')).status).toBe(404);
    });

    it('renders in a registered CRS', async () => {
        const style = {
            version: 8,
            sources: {},
            layers: [
                {
                    id: 'bg',
                    type: 'background',
                    paint: { 'background-color': '#ff0000' },
                },
            ],
        };
        const degree = { unit: 'degree' };
        // WGS 84 / UTM zone 54N (EPSG:32654)
        const projjson = {
            type: 'ProjectedCRS',
            name: 'WGS 84 / UTM zone 54N',
            base_crs: {
                name: 'WGS 84',
                datum: {
                    type: 'GeodeticReferenceFrame',
                    name: 'World Geodetic System 1984',
                    ellipsoid: {
                        name: 'WGS 84',
                        semi_major_axis: 6378137,
                        inverse_flattening: 298.257223563,
                    },
                },
                coordinate_system: {
                    subtype: 'ellipsoidal',
                    axis: [
                        {
                            name: 'Lat',
                            abbreviation: 'Lat',
                            direction: 'north',
                            ...degree,
                        },
                        {
                            name: 'Lon',
                            abbreviation: 'Lon',
                            direction: 'east',
                            ...degree,
                        },
                    ],
                },
            },
            conversion: {
                name: 'UTM zone 54N',
                method: { name: 'Transverse Mercator' },
                parameters: [
                    { name: 'Latitude of natural origin', value: 0, ...degree },
                    {
                        name: 'Longitude of natural origin',
                        value: 141,
                        ...degree,
                    },
                    {
                        name: 'Scale factor at natural origin',
                        value: 0.9996,
                        unit: 'unity',
                    },
                    { name: 'False easting', value: 500000, unit: 'metre' },
                    { name: 'False northing', value: 0, unit: 'metre' },
                ],
            },
            coordinate_system: {
                subtype: 'Cartesian',
                axis: [
                    {
                        name: 'Easting',
                        abbreviation: 'E',
                        direction: 'east',
                        unit: 'metre',
                    },
                    {
                        name: 'Northing',
                        abbreviation: 'N',
                        direction: 'north',
                        unit: 'metre',
                    },
                ],
            },
        };
        // An OGC TileMatrixSet with tiles twice as wide as tall, 3 x 1 of them at level 0
        const tileMatrixSet = {
            tileMatrices: [
                {
                    cellSize: 1000,
                    pointOfOrigin: [-500000, 5000000],
                    tileWidth: 256,
                    tileHeight: 128,
                    matrixWidth: 3,
                    matrixHeight: 1,
                },
            ],
        };
        const catalog: Record<string, Crs> = {
            utm: { projjson, tileMatrixSet },
            nogrid: { projjson },
            foo: { projjson: { type: 'Foo' }, tileMatrixSet },
        };
        const { app } = initServer({
            port: 8989,
            cache: cache.noneCache(),
            debug: false,
            crs: {
                ids: Object.keys(catalog),
                get: async (id) =>
                    Object.hasOwn(catalog, id) ? catalog[id] : undefined,
            },
        });
        const post = (path: string) =>
            app.request(path, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ style }),
            });
        for (const [path, width, height] of [
            // x = 2 is past 2^0 but in the grid
            ['/tiles/0/2/0.png?crs=utm&tileSize=256', 256, 128],
            [
                '/clip.png?crs=utm&bbox=300000,3900000,500000,4000000&size=200',
                200,
                100,
            ],
            ['/view/0/35.68/139.77/30/64x32.png?crs=utm', 64, 32],
            // a box needs no grid
            ['/clip.png?crs=nogrid&bbox=0,0,2,1&size=20', 20, 10],
        ] as const) {
            const res = await post(path);
            expect(res.status, path).toBe(200);
            const size = sizeOf(new Uint8Array(await res.arrayBuffer()));
            expect([size.width, size.height], path).toEqual([width, height]);
        }

        // GET too
        const dir = mkdtempSync(join(tmpdir(), 'chiitiler-'));
        try {
            writeFileSync(join(dir, 'style.json'), JSON.stringify(style));
            const res = await app.request(
                `/tiles/0/1/0.png?crs=utm&tileSize=256&url=file://${dir}/style.json`,
            );
            expect(res.status).toBe(200);
            const size = sizeOf(new Uint8Array(await res.arrayBuffer()));
            expect([size.width, size.height]).toEqual([256, 128]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }

        // definitions
        expect(await (await app.request('/crs')).json()).toEqual([
            { id: 'utm', name: 'WGS 84 / UTM zone 54N' },
            { id: 'nogrid', name: 'WGS 84 / UTM zone 54N' },
            { id: 'foo', name: 'foo' },
        ]);
        const def = await app.request('/crs/utm');
        expect(await def.json()).toEqual({ projjson, tileMatrixSet });
        expect((await app.request('/crs/toString')).status).toBe(404);

        // a CRS in the body, taking precedence over ?crs=
        const withBody = (path: string, crs: unknown) =>
            app.request(path, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ style, crs }),
            });
        for (const path of [
            '/tiles/0/2/0.png?tileSize=256',
            '/tiles/0/2/0.png?tileSize=256&crs=nogrid',
            '/tiles/0/2/0.png?tileSize=256&crs=unknown',
        ]) {
            const res = await withBody(path, { projjson, tileMatrixSet });
            expect(res.status, path).toBe(200);
            const size = sizeOf(new Uint8Array(await res.arrayBuffer()));
            expect([size.width, size.height], path).toEqual([256, 128]);
        }
        for (const crs of [
            'EPSG:32654',
            null,
            {},
            { projjson: 'EPSG:32654' },
            { projjson, tileMatrixSet: 1 },
            { projjson: { type: 'Foo' }, tileMatrixSet },
        ]) {
            const res = await withBody('/tiles/0/0/0.png', crs);
            expect(res.status, JSON.stringify(crs)).toBe(400);
        }

        for (const path of [
            '/tiles/0/0/0.png?crs=EPSG:32654', // not registered
            '/tiles/0/3/0.png?crs=utm', // outside the grid
            '/tiles/1/0/0.png?crs=utm', // no such level
            '/tiles/0/0/0.png?crs=nogrid', // no grid
            '/tiles/0/0/0.png?crs=foo', // unsupported
        ]) {
            const res = await post(path);
            expect(res.status, path).toBe(400);
        }
    });

    it('limits image sizes and request bodies', async () => {
        const { app } = initServer({
            port: 8989,
            cache: cache.noneCache(),
            debug: false,
            maxSize: 1000,
        });
        const style = { version: 8, sources: {}, layers: [] };
        const post = (path: string, body: string) =>
            app.request(path, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body,
            });
        for (const path of [
            '/view/1/0/0/0/1001x10.png',
            '/clip.png?bbox=0,0,1,1&size=1001',
            '/tiles/0/0/0.png?tileSize=1000&margin=2',
        ]) {
            const res = await post(path, JSON.stringify({ style }));
            expect(res.status, path).toBe(400);
            expect(await res.text()).toBe(
                'image sides must be at most 1000 px',
            );
        }
        const ok = await post(
            '/view/1/0/0/0/1000x10.png',
            JSON.stringify({ style }),
        );
        expect(ok.status).toBe(200);

        const big = await post(
            '/tiles/0/0/0.png',
            JSON.stringify({ style, padding: 'x'.repeat(17 * 1024 * 1024) }),
        );
        expect(big.status).toBe(413);
    });

    it('sets caching and CORS headers', async () => {
        const plain = initServer({
            port: 8989,
            cache: cache.noneCache(),
            debug: false,
        }).app;
        const { app } = initServer({
            port: 8989,
            cache: cache.noneCache(),
            debug: false,
            cacheControl: 'public, max-age=60',
            corsOrigins: ['*'],
        });
        const dir = mkdtempSync(join(tmpdir(), 'chiitiler-'));
        const style = join(dir, 'style.json');
        writeFileSync(
            style,
            JSON.stringify({ version: 8, sources: {}, layers: [] }),
        );
        const path = `/tiles/0/0/0.png?url=${encodeURIComponent(`file://${style}`)}`;
        try {
            const none = await plain.request(path);
            expect(none.status).toBe(200);
            expect(none.headers.get('cache-control')).toBeNull();
            expect(none.headers.get('access-control-allow-origin')).toBeNull();

            const res = await app.request(path, {
                headers: { Origin: 'https://example.com' },
            });
            expect(res.headers.get('cache-control')).toBe('public, max-age=60');
            expect(res.headers.get('access-control-allow-origin')).toBe('*');
            const tag = res.headers.get('etag');
            expect(tag).toBeTruthy();
            const again = await app.request(path, {
                headers: { 'If-None-Match': tag! },
            });
            expect(again.status).toBe(304);
            expect(again.headers.get('cache-control')).toBe(
                'public, max-age=60',
            );
        } finally {
            rmSync(dir, { recursive: true });
        }

        // errors are not marked cacheable
        const bad = await app.request('/tiles/0/0/0.gif?url=x');
        expect(bad.status).toBe(400);
        expect(bad.headers.get('cache-control')).toBeNull();
        expect((await app.request('/other.png?url=x')).status).toBe(404);
    });

    it('keeps the event loop free while rendering', async () => {
        const { app } = initServer({
            port: 8989,
            cache: cache.noneCache(),
            debug: false,
        });
        // a dense city tile with labels: tens of ms of drawing
        const url = `file://${process.cwd()}/tests/fixtures/bench/style.json`;
        const path = `/tiles/12/2175/1492.png?url=${encodeURIComponent(url)}`;
        expect((await app.request(path)).status).toBe(200); // load resources
        let last = performance.now();
        let longest = 0;
        const timer = setInterval(() => {
            const now = performance.now();
            longest = Math.max(longest, now - last);
            last = now;
        }, 1);
        const renders = [0, 1, 2].map((i) =>
            app.request(`${path}&margin=${2 * i}`),
        );
        for (const res of await Promise.all(renders))
            expect(res.status).toBe(200);
        clearInterval(timer);
        expect(longest).toBeLessThan(50);
    });
});

describe('load', () => {
    it('answers 503 beyond maxRenders, and serves again once they end', async () => {
        // an upstream answering after 300 ms keeps renders in progress
        const upstream = http
            .createServer((_, res) => {
                setTimeout(() => res.writeHead(404).end(), 300);
            })
            .listen(0);
        await new Promise((resolve) => upstream.once('listening', resolve));
        const { port } = upstream.address() as { port: number };
        try {
            const { app } = initServer({
                port: 0,
                cache: cache.noneCache(),
                debug: false,
                maxRenders: 2,
            });
            const style = {
                version: 8,
                sources: {
                    r: {
                        type: 'raster',
                        tiles: [`http://127.0.0.1:${port}/{z}/{x}/{y}`],
                    },
                },
                layers: [{ id: 'r', type: 'raster', source: 'r' }],
            };
            const post = (x: number) =>
                app.request(`/tiles/1/${x % 2}/0.png`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ style }),
                });
            const responses = await Promise.all([0, 1, 2, 3].map(post));
            const statuses = responses.map((r) => r.status).sort();
            expect(statuses).toEqual([200, 200, 503, 503]);
            const busy = responses.find((r) => r.status === 503);
            expect(busy?.headers.get('Retry-After')).toBe('1');
            expect((await post(0)).status).toBe(200);
        } finally {
            upstream.close();
        }
    });

    it('wms', async () => {
        const catalog: Record<string, Crs> = Object.fromEntries(
            ['EPSG-4326', 'EPSG-6677'].map((id) => [
                id,
                JSON.parse(readFileSync(`crs/${id}.json`, 'utf8')),
            ]),
        );
        const { app } = initServer({
            port: 8989,
            cache: cache.noneCache(),
            debug: false,
            crs: {
                ids: Object.keys(catalog),
                get: async (id) =>
                    Object.hasOwn(catalog, id) ? catalog[id] : undefined,
            },
        });
        // red over Tokyo (lon 139.7–139.8, lat 35.65–35.75) on white
        const style = {
            version: 8,
            sources: {
                a: {
                    type: 'geojson',
                    data: {
                        type: 'Polygon',
                        coordinates: [
                            [
                                [139.7, 35.65],
                                [139.8, 35.65],
                                [139.8, 35.75],
                                [139.7, 35.75],
                                [139.7, 35.65],
                            ],
                        ],
                    },
                },
            },
            layers: [
                {
                    id: 'bg',
                    type: 'background',
                    paint: { 'background-color': '#ffffff' },
                },
                {
                    id: 'a',
                    type: 'fill',
                    source: 'a',
                    paint: { 'fill-color': '#ff0000' },
                },
            ],
        };
        const dir = mkdtempSync(join(tmpdir(), 'chiitiler-'));
        try {
            writeFileSync(join(dir, 'style.json'), JSON.stringify(style));
            const base = `/wms?url=file://${dir}/style.json&SERVICE=WMS`;
            const map = (q: string) =>
                app.request(`${base}&REQUEST=GetMap&LAYERS=map&${q}`);
            /** [width, height, RGB of the center pixel] */
            const look = async (res: Response) => {
                const buf = new Uint8Array(await res.arrayBuffer());
                const { width = 0, height = 0 } = sizeOf(buf);
                const px = new Transformer(Buffer.from(buf)).rawPixelsSync();
                const i = (Math.floor(height / 2) * width + width / 2) * 4;
                return [width, height, [...px.subarray(i, i + 3)]];
            };
            const red = [255, 0, 0];
            const white = [255, 255, 255];
            const R = 6378137;
            const mx = (lon: number) => (lon * Math.PI * R) / 180;
            const my = (lat: number) =>
                R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
            for (const [q, expected] of [
                // 1.3.0 EPSG:4326 is lat/lon
                [
                    'VERSION=1.3.0&CRS=EPSG:4326&BBOX=35.68,139.73,35.72,139.77&WIDTH=64&HEIGHT=64&FORMAT=image/png',
                    [64, 64, red],
                ],
                // …lon/lat is outside Tokyo
                [
                    'VERSION=1.3.0&CRS=EPSG:4326&BBOX=35.68,35.68,35.72,35.72&WIDTH=64&HEIGHT=64&FORMAT=image/png',
                    [64, 64, white],
                ],
                // 1.1.1 is always x/y
                [
                    'VERSION=1.1.1&SRS=EPSG:4326&BBOX=139.73,35.68,139.77,35.72&WIDTH=64&HEIGHT=64&FORMAT=image/png',
                    [64, 64, red],
                ],
                [
                    'VERSION=1.3.0&CRS=CRS:84&BBOX=139.73,35.68,139.77,35.72&WIDTH=64&HEIGHT=64&FORMAT=image/png',
                    [64, 64, red],
                ],
                [
                    `version=1.3.0&crs=EPSG:3857&bbox=${mx(139.73)},${my(35.68)},${mx(139.77)},${my(35.72)}&width=64&height=64&format=image/png`,
                    [64, 64, red],
                ],
                // JGD2011 zone IX (origin 36N 139°50'E) is northing/easting: ~(-33300, -7500) is in Tokyo
                [
                    'VERSION=1.3.0&CRS=EPSG:6677&BBOX=-34300,-8500,-32300,-6500&WIDTH=64&HEIGHT=64&FORMAT=image/png',
                    [64, 64, red],
                ],
                // stretched to the size asked for
                [
                    'VERSION=1.3.0&CRS=CRS:84&BBOX=139.73,35.68,139.77,35.72&WIDTH=100&HEIGHT=30&FORMAT=image/png',
                    [100, 30, red],
                ],
            ] as const) {
                const res = await map(q);
                expect(res.status, q).toBe(200);
                expect(await look(res), q).toEqual(expected);
            }

            const webp = await map(
                'CRS=CRS:84&BBOX=0,0,1,1&WIDTH=8&HEIGHT=8&FORMAT=image/webp',
            );
            expect(webp.headers.get('Content-Type')).toBe('image/webp');

            for (const [q, message] of [
                [
                    'CRS=EPSG:9999&BBOX=0,0,1,1&WIDTH=8&HEIGHT=8&FORMAT=image/png',
                    'unsupported crs',
                ],
                [
                    'CRS=CRS:84&BBOX=0,0,1&WIDTH=8&HEIGHT=8&FORMAT=image/png',
                    'invalid bbox',
                ],
                [
                    'CRS=CRS:84&BBOX=1,0,0,1&WIDTH=8&HEIGHT=8&FORMAT=image/png',
                    'invalid bbox',
                ],
                [
                    'CRS=CRS:84&BBOX=0,0,1,1&WIDTH=8&HEIGHT=5000&FORMAT=image/png',
                    'invalid width or height',
                ],
                [
                    'CRS=CRS:84&BBOX=0,0,1,1&WIDTH=8&HEIGHT=8&FORMAT=image/gif',
                    'invalid format',
                ],
            ]) {
                const res = await map(q);
                expect(res.status, q).toBe(400);
                expect(await res.text(), q).toBe(message);
            }
            expect((await app.request(`${base}&REQUEST=Foo`)).status).toBe(400);
            expect((await app.request('/wms?REQUEST=GetMap')).status).toBe(400);

            const caps = await app.request(`${base}&REQUEST=GetCapabilities`);
            expect(caps.headers.get('Content-Type')).toContain('text/xml');
            const text = await caps.text();
            for (const s of [
                '<CRS>EPSG:3857</CRS>',
                '<CRS>CRS:84</CRS>',
                '<CRS>EPSG:6677</CRS>',
                '<Name>map</Name>',
                `/wms?url=${encodeURIComponent(`file://${dir}/style.json`)}&amp;`,
            ])
                expect(text).toContain(s);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
