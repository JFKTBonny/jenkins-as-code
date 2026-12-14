package com.afromarket.catalog;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * Checks the shared admin token sent by the gateway's back-office.
 * An empty configured token closes the admin endpoints entirely.
 */
@Component
public class AdminGuard {

    private final byte[] expected;

    public AdminGuard(@Value("${catalog.admin-token:}") String token) {
        this.expected = token.getBytes(StandardCharsets.UTF_8);
    }

    public boolean allows(String presented) {
        if (expected.length == 0 || presented == null) {
            return false;
        }
        // Constant-time comparison: the time taken does not reveal how much matched
        return MessageDigest.isEqual(expected, presented.getBytes(StandardCharsets.UTF_8));
    }
}
