package com.example.app;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.test.context.SpringBootTest;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class HealthCheckTest {

    @Value("${local.server.port}")
    private int port;

    @Test
    void returnsZeroWhenServiceIsHealthy() {
        assertEquals(0, HealthCheck.run("http://127.0.0.1:" + port + "/health"));
    }

    @Test
    void returnsOneWhenEndpointIsMissing() {
        assertEquals(1, HealthCheck.run("http://127.0.0.1:" + port + "/does-not-exist"));
    }

    @Test
    void returnsOneWhenNothingListens() {
        assertEquals(1, HealthCheck.run("http://127.0.0.1:1/health"));
    }
}
