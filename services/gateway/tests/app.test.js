'use strict';

const request = require('supertest');
const { createApp } = require('../src/app');

describe('node-app', () => {
  let app;

  beforeEach(() => {
    app = createApp();
  });

  test('index and health respond', async () => {
    await request(app).get('/').expect(200, { service: 'node-app', docs: '/api/tasks' });
    await request(app).get('/health').expect(200, { status: 'UP' });
  });

  test('security headers are present', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toBeDefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['cache-control']).toBe('no-store');
  });

  test('create, list, get and delete a task', async () => {
    const created = await request(app)
      .post('/api/tasks')
      .send({ title: '  Write tests  ' })
      .expect(201);
    expect(created.headers.location).toBe('/api/tasks/1');
    expect(created.body).toEqual({ id: 1, title: 'Write tests', done: false });

    await request(app).post('/api/tasks').send({ title: 'Second' }).expect(201);
    const list = await request(app).get('/api/tasks').expect(200);
    expect(list.body.map((t) => t.id)).toEqual([1, 2]);

    await request(app).get('/api/tasks/1').expect(200);
    await request(app).delete('/api/tasks/1').expect(204);
    await request(app).get('/api/tasks/1').expect(404);
    await request(app).delete('/api/tasks/1').expect(404);
  });

  test('rejects invalid titles', async () => {
    await request(app).post('/api/tasks').send({ title: '   ' }).expect(400);
    await request(app).post('/api/tasks').send({}).expect(400);
    await request(app).post('/api/tasks').send({ title: 42 }).expect(400);
    await request(app).post('/api/tasks').send({ title: 'x'.repeat(201) }).expect(400);
  });

  test('malformed JSON returns 400 without a stack trace', async () => {
    const res = await request(app)
      .post('/api/tasks')
      .set('Content-Type', 'application/json')
      .send('{"title":')
      .expect(400);
    expect(res.body).toEqual({ error: 'bad request' });
  });

  test('unknown routes return 404', async () => {
    await request(app).get('/nope').expect(404, { error: 'not found' });
  });
});
