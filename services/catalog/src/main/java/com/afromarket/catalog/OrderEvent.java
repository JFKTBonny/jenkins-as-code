package com.afromarket.catalog;

import java.util.List;
import java.util.UUID;

/** An event on the orders.events topic (see docs/ecommerce-architecture.md). */
public record OrderEvent(UUID eventId, String type, UUID orderId, List<Item> items) {

    public record Item(UUID productId, int quantity) {
    }
}
