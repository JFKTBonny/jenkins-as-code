package com.afromarket.catalog;

import static org.assertj.core.api.Assertions.assertThat;

import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import org.junit.jupiter.api.Test;

class SupportTest {

    @Test
    void healthCheckReturnsZeroOnlyFor200() throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/ok", exchange -> {
            exchange.sendResponseHeaders(200, -1);
            exchange.close();
        });
        server.createContext("/down", exchange -> {
            exchange.sendResponseHeaders(503, -1);
            exchange.close();
        });
        server.start();
        try {
            String base = "http://127.0.0.1:" + server.getAddress().getPort();
            assertThat(HealthCheck.run(base + "/ok")).isZero();
            assertThat(HealthCheck.run(base + "/down")).isEqualTo(1);
        } finally {
            server.stop(0);
        }
        assertThat(HealthCheck.run("http://127.0.0.1:1/health")).isEqualTo(1);
    }

    @Test
    void adminGuardIsClosedWithoutAToken() {
        assertThat(new AdminGuard("").allows("anything")).isFalse();
        assertThat(new AdminGuard("secret").allows(null)).isFalse();
        assertThat(new AdminGuard("secret").allows("secret")).isTrue();
    }
}
