package com.example.app;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class Application {

    public static void main(String[] args) {
        // `java -jar app.jar --healthcheck` is used by the Docker HEALTHCHECK,
        // so the runtime image needs no curl/wget.
        if (args.length > 0 && "--healthcheck".equals(args[0])) {
            System.exit(HealthCheck.run(HealthCheck.DEFAULT_URL));
        }
        SpringApplication.run(Application.class, args);
    }
}
