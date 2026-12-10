'use strict';

const MAX_TITLE_LENGTH = 200;

/** In-memory store. Swap for a database in a real service. */
class TaskStore {
  constructor() {
    this.tasks = new Map();
    this.nextId = 1;
  }

  findAll() {
    return [...this.tasks.values()].sort((a, b) => a.id - b.id);
  }

  findById(id) {
    return this.tasks.get(id) || null;
  }

  create(title) {
    const task = { id: this.nextId++, title, done: false };
    this.tasks.set(task.id, task);
    return task;
  }

  delete(id) {
    return this.tasks.delete(id);
  }
}

module.exports = { TaskStore, MAX_TITLE_LENGTH };
