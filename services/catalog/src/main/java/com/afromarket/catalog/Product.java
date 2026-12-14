package com.afromarket.catalog;

import java.util.UUID;

/** A product as served by the API. Money is an integer number of cents. */
public record Product(
        UUID id,
        String sku,
        String name,
        String description,
        String category,
        String origin,
        int priceCents,
        String currency,
        String emoji,
        int soldCount) {
}
