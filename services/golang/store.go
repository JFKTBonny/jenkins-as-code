package main

import (
	"sort"
	"sync"
)

// MaxTitleLength is the longest task title the API accepts.
const MaxTitleLength = 200

// Task is a single to-do item.
type Task struct {
	ID    int64  `json:"id"`
	Title string `json:"title"`
	Done  bool   `json:"done"`
}

// TaskStore is a thread-safe in-memory store. Swap for a database in a real service.
type TaskStore struct {
	mu     sync.RWMutex
	tasks  map[int64]Task
	nextID int64
}

// NewTaskStore returns an empty store.
func NewTaskStore() *TaskStore {
	return &TaskStore{tasks: make(map[int64]Task), nextID: 1}
}

// FindAll returns all tasks ordered by ID.
func (s *TaskStore) FindAll() []Task {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]Task, 0, len(s.tasks))
	for _, t := range s.tasks {
		out = append(out, t)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// FindByID returns the task and whether it exists.
func (s *TaskStore) FindByID(id int64) (Task, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	t, ok := s.tasks[id]
	return t, ok
}

// Create adds a new task with the given title.
func (s *TaskStore) Create(title string) Task {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := Task{ID: s.nextID, Title: title}
	s.tasks[t.ID] = t
	s.nextID++
	return t
}

// Delete removes a task and reports whether it existed.
func (s *TaskStore) Delete(id int64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.tasks[id]; !ok {
		return false
	}
	delete(s.tasks, id)
	return true
}
