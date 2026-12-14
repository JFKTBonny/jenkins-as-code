package com.afromarket.catalog;

import static org.assertj.core.api.Assertions.assertThat;

import com.afromarket.catalog.OrderEventHandler.Outcome;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.annotation.DirtiesContext;

@SpringBootTest
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_EACH_TEST_METHOD)
class OrderEventHandlerTest {

    private static final UUID BERBERE = UUID.fromString("a0000000-0000-4000-8000-000000000001");
    private static final UUID KENTE = UUID.fromString("a0000000-0000-4000-8000-000000000013");

    @Autowired
    private OrderEventHandler handler;

    @Autowired
    private OrderEventsListener listener;

    @Autowired
    private ProductRepository products;

    private static String paid(UUID eventId) {
        return """
                {"eventId":"%s","type":"OrderPaid","occurredAt":"2026-12-14T10:00:00Z",
                 "orderId":"%s","items":[{"productId":"%s","quantity":2},{"productId":"%s","quantity":1}]}
                """.formatted(eventId, UUID.randomUUID(), BERBERE, KENTE);
    }

    private int sold(UUID id) {
        return products.findById(id).orElseThrow().soldCount();
    }

    @Test
    void orderPaidAddsToSoldCountsExactlyOnce() {
        String event = paid(UUID.randomUUID());
        assertThat(handler.handle(event)).isEqualTo(Outcome.APPLIED);
        assertThat(handler.handle(event)).isEqualTo(Outcome.DUPLICATE);
        assertThat(sold(BERBERE)).isEqualTo(2);
        assertThat(sold(KENTE)).isEqualTo(1);
    }

    @Test
    void bestSellersComeFirst() {
        listener.onMessage(paid(UUID.randomUUID()));
        assertThat(products.findAll(null, true).getFirst().id()).isEqualTo(BERBERE);
        assertThat(products.findAll("textiles", true).getFirst().id()).isEqualTo(KENTE);
    }

    @Test
    void otherEventTypesAreIgnored() {
        String placed = paid(UUID.randomUUID()).replace("OrderPaid", "OrderPlaced");
        assertThat(handler.handle(placed)).isEqualTo(Outcome.IGNORED);
        assertThat(sold(BERBERE)).isZero();
    }

    @Test
    void invalidMessagesAreSkipped() {
        assertThat(handler.handle("not json")).isEqualTo(Outcome.INVALID);
        assertThat(handler.handle("{\"type\":\"OrderPaid\"}")).isEqualTo(Outcome.INVALID);
        assertThat(handler.handle("null")).isEqualTo(Outcome.INVALID);
        String badItems = """
                {"eventId":"%s","type":"OrderPaid","items":[{"productId":null,"quantity":1}]}
                """.formatted(UUID.randomUUID());
        assertThat(handler.handle(badItems)).isEqualTo(Outcome.INVALID);
        String noItems = "{\"eventId\":\"%s\",\"type\":\"OrderPaid\"}".formatted(UUID.randomUUID());
        assertThat(handler.handle(noItems)).isEqualTo(Outcome.INVALID);
    }
}
