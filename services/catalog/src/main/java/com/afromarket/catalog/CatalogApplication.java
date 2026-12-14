package com.afromarket.catalog;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class CatalogApplication {

    public static void main(String[] args) {
        // `java -jar app.jar --healthcheck` is used by the Docker HEALTHCHECK
        if (args.length > 0 && "--healthcheck".equals(args[0])) {
            System.exit(HealthCheck.run(HealthCheck.DEFAULT_URL));
        }
        SpringApplication.run(CatalogApplication.class, args);
    }
}
