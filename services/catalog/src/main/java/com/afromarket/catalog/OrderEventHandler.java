package com.afromarket.catalog;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.json.JsonMapper;

/**
 * Applies orders.events to the catalog: an OrderPaid adds its quantities to
 * the products' sold counts. Other event types are ignored, so new types can
 * be added to the topic without breaking this consumer.
 */
@Service
public class OrderEventHandler {

    public enum Outcome { APPLIED, DUPLICATE, IGNORED, INVALID }

    private static final Logger LOG = LoggerFactory.getLogger(OrderEventHandler.class);

    private final ProductRepository products;
    private final JsonMapper json;

    public OrderEventHandler(ProductRepository products, JsonMapper json) {
        this.products = products;
        this.json = json;
    }

    @Transactional
    public Outcome handle(String message) {
        OrderEvent event;
        try {
            event = json.readValue(message, OrderEvent.class);
        } catch (JacksonException e) {
            LOG.warn("skipping an orders.events message that is not valid JSON");
            return Outcome.INVALID;
        }
        if (event == null || event.eventId() == null || event.type() == null) {
            LOG.warn("skipping an orders.events message without eventId or type");
            return Outcome.INVALID;
        }
        if (!"OrderPaid".equals(event.type())) {
            return Outcome.IGNORED;
        }
        if (event.items() == null || event.items().stream().anyMatch(i -> i.productId() == null || i.quantity() < 1)) {
            LOG.warn("skipping OrderPaid {} with invalid items", event.eventId());
            return Outcome.INVALID;
        }
        // Same transaction: the event id and the sold counts commit together, or neither does
        if (!products.markProcessed(event.eventId())) {
            return Outcome.DUPLICATE;
        }
        event.items().forEach(item -> products.addSold(item.productId(), item.quantity()));
        LOG.info("order {} paid: sold counts updated", event.orderId());
        return Outcome.APPLIED;
    }
}
