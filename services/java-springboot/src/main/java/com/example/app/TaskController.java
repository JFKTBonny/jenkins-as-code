package com.example.app;

import java.net.URI;
import java.util.List;
import java.util.Map;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class TaskController {

    static final int MAX_TITLE_LENGTH = 200;

    private final TaskStore store;

    public TaskController(TaskStore store) {
        this.store = store;
    }

    public record CreateTaskRequest(String title) {
    }

    @GetMapping("/")
    public Map<String, String> index() {
        return Map.of("service", "spring-app", "docs", "/api/tasks");
    }

    @GetMapping("/health")
    public Map<String, String> health() {
        return Map.of("status", "UP");
    }

    @GetMapping("/api/tasks")
    public List<Task> list() {
        return store.findAll();
    }

    @GetMapping("/api/tasks/{id}")
    public ResponseEntity<Task> get(@PathVariable long id) {
        return ResponseEntity.of(store.findById(id));
    }

    @PostMapping("/api/tasks")
    public ResponseEntity<Object> create(@RequestBody(required = false) CreateTaskRequest request) {
        String title = request == null || request.title() == null ? "" : request.title().strip();
        if (title.isEmpty() || title.length() > MAX_TITLE_LENGTH) {
            return ResponseEntity.badRequest()
                .body(Map.of("error", "title is required and must be at most " + MAX_TITLE_LENGTH + " characters"));
        }
        Task task = store.create(title);
        return ResponseEntity.created(URI.create("/api/tasks/" + task.id())).body(task);
    }

    @DeleteMapping("/api/tasks/{id}")
    public ResponseEntity<Void> delete(@PathVariable long id) {
        return store.delete(id) ? ResponseEntity.noContent().build() : ResponseEntity.notFound().build();
    }
}
