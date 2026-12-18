import { Hono } from 'hono';

import { Chiitiler } from '../render/index.js';
import * as crs from './controllers/crs.js';
import { clip, tile, view } from './controllers/image.js';
import { wms } from './controllers/wms.js';
import { type Env, factory, type RouteOptions } from './factory.js';

function routes(options: RouteOptions) {
    const chiitiler = new Chiitiler(options);
    const routeOptions = { ...options, renders: { count: 0 } };
    return (
        new Hono<Env>()
            .use(
                factory.defineMiddleware(async (c, next) => {
                    c.set('chiitiler', chiitiler);
                    c.set('options', routeOptions);
                    await next();
                }),
            )
            .get('/crs', crs.list)
            .get('/crs/:id', crs.show)
            .get('/tiles/:z/:x/:y_ext', tile.get)
            .post('/tiles/:z/:x/:y_ext', tile.post)
            // only clip.<ext> and clip@<n>x.<ext>: other paths are not found
            .get('/:file{clip(?:@\\d+x)?\\.[^/]*}', clip.get)
            .post('/:file{clip(?:@\\d+x)?\\.[^/]*}', clip.post)
            .get('/view/:zoom/:lat/:lon/:bearing/:dimensions_ext', view.get)
            .post('/view/:zoom/:lat/:lon/:bearing/:dimensions_ext', view.post)
            .get('/wms', wms)
    );
}

export { routes };
