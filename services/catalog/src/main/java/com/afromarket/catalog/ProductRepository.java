package com.afromarket.catalog;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.Collection;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

/** All SQL of the catalog. Parameters are always bound, never concatenated. */
@Repository
public class ProductRepository {

    private static final String COLUMNS =
            "id, sku, name, description, category, origin, price_cents, currency, emoji, sold_count";

    private final JdbcClient jdbc;

    public ProductRepository(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    // Every query is a compile-time constant: values are bound as parameters,
    // and the ORDER BY is chosen between two fixed strings, never built from input.
    private static final String SELECT_ALL = "SELECT " + COLUMNS + " FROM products";
    private static final String BY_CATEGORY = " WHERE category = :category";
    private static final String BY_NAME = " ORDER BY category, name";
    private static final String BY_SALES = " ORDER BY sold_count DESC, name";

    public List<Product> findAll(String category, boolean bestSellersFirst) {
        if (category == null) {
            return jdbc.sql(bestSellersFirst ? SELECT_ALL + BY_SALES : SELECT_ALL + BY_NAME)
                    .query(ProductRepository::map)
                    .list();
        }
        return jdbc.sql(bestSellersFirst ? SELECT_ALL + BY_CATEGORY + BY_SALES : SELECT_ALL + BY_CATEGORY + BY_NAME)
                .param("category", category)
                .query(ProductRepository::map)
                .list();
    }

    public List<Product> findByIds(Collection<UUID> ids) {
        if (ids.isEmpty()) {
            return List.of();
        }
        return jdbc.sql(SELECT_ALL + " WHERE id IN (:ids) ORDER BY name")
                .param("ids", ids)
                .query(ProductRepository::map)
                .list();
    }

    public Optional<Product> findById(UUID id) {
        return jdbc.sql(SELECT_ALL + " WHERE id = :id")
                .param("id", id)
                .query(ProductRepository::map)
                .optional();
    }

    public void insert(UUID id, ProductRequest r) {
        jdbc.sql("""
                INSERT INTO products (id, sku, name, description, category, origin, price_cents, currency, emoji)
                VALUES (:id, :sku, :name, :description, :category, :origin, :price, 'EUR', :emoji)
                """)
                .param("id", id)
                .param("sku", r.sku())
                .param("name", r.name())
                .param("description", r.description())
                .param("category", r.category())
                .param("origin", r.origin())
                .param("price", r.priceCents())
                .param("emoji", r.emoji())
                .update();
    }

    public boolean update(UUID id, ProductRequest r) {
        return jdbc.sql("""
                UPDATE products SET sku = :sku, name = :name, description = :description, category = :category,
                       origin = :origin, price_cents = :price, emoji = :emoji
                WHERE id = :id
                """)
                .param("id", id)
                .param("sku", r.sku())
                .param("name", r.name())
                .param("description", r.description())
                .param("category", r.category())
                .param("origin", r.origin())
                .param("price", r.priceCents())
                .param("emoji", r.emoji())
                .update() == 1;
    }

    /** Records an event id; returns false when it was already processed. */
    public boolean markProcessed(UUID eventId) {
        return jdbc.sql("INSERT INTO processed_events (event_id) SELECT :id WHERE NOT EXISTS "
                        + "(SELECT 1 FROM processed_events WHERE event_id = :id)")
                .param("id", eventId)
                .update() == 1;
    }

    public void addSold(UUID productId, int quantity) {
        jdbc.sql("UPDATE products SET sold_count = sold_count + :qty WHERE id = :id")
                .param("qty", quantity)
                .param("id", productId)
                .update();
    }

    public boolean isReachable() {
        return jdbc.sql("SELECT 1").query(Integer.class).single() == 1;
    }

    private static Product map(ResultSet rs, int row) throws SQLException {
        return new Product(
                rs.getObject("id", UUID.class),
                rs.getString("sku"),
                rs.getString("name"),
                rs.getString("description"),
                rs.getString("category"),
                rs.getString("origin"),
                rs.getInt("price_cents"),
                rs.getString("currency").trim(),
                rs.getString("emoji"),
                rs.getInt("sold_count"));
    }
}
