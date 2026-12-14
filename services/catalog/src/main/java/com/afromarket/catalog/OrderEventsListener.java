package com.afromarket.catalog;

import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;

/**
 * Kafka entry point, kept thin so the logic in {@link OrderEventHandler} is
 * unit-tested without a broker. The offset is committed after handle()
 * returns, so a crash replays the event (and the handler deduplicates it).
 */
@Component
public class OrderEventsListener {

    private final OrderEventHandler handler;

    public OrderEventsListener(OrderEventHandler handler) {
        this.handler = handler;
    }

    @KafkaListener(topics = "orders.events", groupId = "catalog", autoStartup = "${catalog.kafka.enabled:true}")
    public void onMessage(String message) {
        handler.handle(message);
    }
}
