package com.afromarket.catalog;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;

/** Body of POST /products and PUT /products/{id}. */
public record ProductRequest(
        String sku,
        String name,
        String description,
        String category,
        String origin,
        Integer priceCents,
        String emoji) {

    public static final Set<String> CATEGORIES =
            Set.of("spices", "pantry", "coffee-tea", "beauty", "textiles", "crafts");

    private static final Pattern SKU_PATTERN = Pattern.compile("[A-Z0-9-]{3,32}");

    /** Returns the list of problems; empty when the request is valid. */
    public List<String> validate() {
        List<String> errors = new ArrayList<>();
        if (sku == null || !SKU_PATTERN.matcher(sku).matches()) {
            errors.add("sku must be 3-32 characters: A-Z, 0-9 or -");
        }
        requireText(errors, "name", name, 120);
        requireText(errors, "description", description, 500);
        requireText(errors, "origin", origin, 56);
        requireText(errors, "emoji", emoji, 16);
        if (category == null || !CATEGORIES.contains(category)) {
            errors.add("category must be one of " + CATEGORIES.stream().sorted().toList());
        }
        if (priceCents == null || priceCents < 1 || priceCents > 1_000_000) {
            errors.add("priceCents must be between 1 and 1000000");
        }
        return errors;
    }

    private static void requireText(List<String> errors, String field, String value, int max) {
        if (value == null || value.isBlank() || value.length() > max) {
            errors.add(field + " is required and must be at most " + max + " characters");
        }
    }
}
