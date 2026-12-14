package com.afromarket.catalog;

import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.springframework.dao.DataAccessException;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class ProductController {

    static final String ADMIN_HEADER = "X-Admin-Token";
    private static final int MAX_IDS = 50;
    private static final String ERROR = "error";

    private final ProductRepository products;
    private final AdminGuard admin;

    public ProductController(ProductRepository products, AdminGuard admin) {
        this.products = products;
        this.admin = admin;
    }

    @GetMapping("/")
    public Map<String, String> index() {
        return Map.of("service", "catalog", "docs", "/products");
    }

    @GetMapping("/health")
    public Map<String, String> health() {
        return Map.of("status", "UP");
    }

    /** Readiness: the database answers. */
    @GetMapping("/ready")
    public ResponseEntity<Map<String, String>> ready() {
        try {
            products.isReachable();
            return ResponseEntity.ok(Map.of("status", "READY"));
        } catch (DataAccessException e) {
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).body(Map.of("status", "DATABASE_DOWN"));
        }
    }

    @GetMapping("/categories")
    public List<String> categories() {
        return ProductRequest.CATEGORIES.stream().sorted().toList();
    }

    /** GET /products, ?category=spices, ?sort=bestsellers, or ?ids=a,b,c (used by orders for prices). */
    @GetMapping("/products")
    public ResponseEntity<Object> list(
            @RequestParam(required = false) String category,
            @RequestParam(required = false) String sort,
            @RequestParam(required = false) String ids) {
        if (ids != null) {
            Optional<List<UUID>> parsed = parseIds(ids);
            if (parsed.isEmpty()) {
                return badRequest("ids must be 1 to " + MAX_IDS + " comma-separated UUIDs");
            }
            return ResponseEntity.ok(products.findByIds(parsed.get()));
        }
        if (category != null && !ProductRequest.CATEGORIES.contains(category)) {
            return badRequest("unknown category");
        }
        return ResponseEntity.ok(products.findAll(category, "bestsellers".equals(sort)));
    }

    @GetMapping("/products/{id}")
    public ResponseEntity<Object> get(@PathVariable String id) {
        return parseId(id)
                .flatMap(products::findById)
                .<ResponseEntity<Object>>map(ResponseEntity::ok)
                .orElseGet(ProductController::notFound);
    }

    @PostMapping("/products")
    public ResponseEntity<Object> create(
            @RequestHeader(name = ADMIN_HEADER, required = false) String token,
            @RequestBody ProductRequest request) {
        if (!admin.allows(token)) {
            return forbidden();
        }
        List<String> errors = request.validate();
        if (!errors.isEmpty()) {
            return ResponseEntity.badRequest().body(Map.of(ERROR, "invalid product", "details", errors));
        }
        UUID id = UUID.randomUUID();
        try {
            products.insert(id, request);
        } catch (DuplicateKeyException e) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of(ERROR, "sku already exists"));
        }
        return ResponseEntity.status(HttpStatus.CREATED)
                .header("Location", "/products/" + id)
                .body(products.findById(id).orElseThrow());
    }

    @PutMapping("/products/{id}")
    public ResponseEntity<Object> update(
            @RequestHeader(name = ADMIN_HEADER, required = false) String token,
            @PathVariable String id,
            @RequestBody ProductRequest request) {
        if (!admin.allows(token)) {
            return forbidden();
        }
        Optional<UUID> productId = parseId(id);
        if (productId.isEmpty()) {
            return notFound();
        }
        List<String> errors = request.validate();
        if (!errors.isEmpty()) {
            return ResponseEntity.badRequest().body(Map.of(ERROR, "invalid product", "details", errors));
        }
        if (!products.update(productId.get(), request)) {
            return notFound();
        }
        return ResponseEntity.ok(products.findById(productId.get()).orElseThrow());
    }

    static Optional<UUID> parseId(String raw) {
        try {
            return Optional.of(UUID.fromString(raw));
        } catch (IllegalArgumentException e) {
            return Optional.empty();
        }
    }

    static Optional<List<UUID>> parseIds(String raw) {
        String[] parts = raw.split(",", -1);
        if (parts.length > MAX_IDS) {
            return Optional.empty();
        }
        List<Optional<UUID>> ids = Arrays.stream(parts).map(String::trim).map(ProductController::parseId).toList();
        if (ids.stream().anyMatch(Optional::isEmpty)) {
            return Optional.empty();
        }
        return Optional.of(ids.stream().map(Optional::get).distinct().toList());
    }

    private static ResponseEntity<Object> badRequest(String message) {
        return ResponseEntity.badRequest().body(Map.of(ERROR, message));
    }

    private static ResponseEntity<Object> notFound() {
        return ResponseEntity.status(HttpStatus.NOT_FOUND).body(Map.of(ERROR, "not found"));
    }

    private static ResponseEntity<Object> forbidden() {
        return ResponseEntity.status(HttpStatus.FORBIDDEN).body(Map.of(ERROR, "admin token required"));
    }
}
