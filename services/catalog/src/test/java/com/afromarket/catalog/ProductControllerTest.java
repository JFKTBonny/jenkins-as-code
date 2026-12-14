package com.afromarket.catalog;

import static org.hamcrest.Matchers.hasSize;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.http.MediaType;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.web.servlet.MockMvc;

@SpringBootTest
@AutoConfigureMockMvc
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_EACH_TEST_METHOD)
class ProductControllerTest {

    private static final String SHEA = "a0000000-0000-4000-8000-000000000011";
    private static final String DJEMBE = "a0000000-0000-4000-8000-000000000016";
    private static final String TOKEN = "test-admin-token";
    private static final String NEW_PRODUCT = """
            {"sku":"SPI-PILI","name":"Pili pili oil","description":"Hot chili oil from Kinshasa.",
             "category":"spices","origin":"DR Congo","priceCents":750,"emoji":"🌶️"}
            """;

    @Autowired
    private MockMvc mvc;

    @Test
    void healthReadyAndIndexAnswer() throws Exception {
        mvc.perform(get("/health")).andExpect(status().isOk()).andExpect(jsonPath("$.status").value("UP"));
        mvc.perform(get("/ready")).andExpect(status().isOk()).andExpect(jsonPath("$.status").value("READY"));
        mvc.perform(get("/")).andExpect(jsonPath("$.service").value("catalog"))
                .andExpect(header().string("X-Content-Type-Options", "nosniff"))
                .andExpect(header().string("Cache-Control", "no-store"));
    }

    @Test
    void listsTheSeededAfroMarketProducts() throws Exception {
        mvc.perform(get("/products"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$", hasSize(18)))
                .andExpect(jsonPath("$[0].currency").value("EUR"));
        mvc.perform(get("/categories")).andExpect(jsonPath("$", hasSize(6)));
    }

    @Test
    void filtersByCategoryAndRejectsUnknownOnes() throws Exception {
        mvc.perform(get("/products").param("category", "textiles"))
                .andExpect(jsonPath("$", hasSize(3)))
                .andExpect(jsonPath("$[0].category").value("textiles"));
        mvc.perform(get("/products").param("category", "cars")).andExpect(status().isBadRequest());
        mvc.perform(get("/products").param("sort", "bestsellers").param("category", "crafts"))
                .andExpect(jsonPath("$", hasSize(3)));
        mvc.perform(get("/products").param("sort", "bestsellers")).andExpect(jsonPath("$", hasSize(18)));
    }

    @Test
    void looksUpProductsByIdsForOrders() throws Exception {
        mvc.perform(get("/products").param("ids", SHEA + "," + DJEMBE + "," + SHEA))
                .andExpect(jsonPath("$", hasSize(2)))
                .andExpect(jsonPath("$[0].name").value("Djembe drum, hand-carved"))
                .andExpect(jsonPath("$[0].priceCents").value(14900));
        mvc.perform(get("/products").param("ids", "nope")).andExpect(status().isBadRequest());
        mvc.perform(get("/products").param("ids", ",".repeat(60))).andExpect(status().isBadRequest());
    }

    @Test
    void getsOneProduct() throws Exception {
        mvc.perform(get("/products/" + SHEA))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.origin").value("Ghana"))
                .andExpect(jsonPath("$.soldCount").value(0));
        mvc.perform(get("/products/a0000000-0000-4000-8000-999999999999")).andExpect(status().isNotFound());
        mvc.perform(get("/products/not-a-uuid")).andExpect(status().isNotFound());
    }

    @Test
    void adminCreatesAndUpdatesProducts() throws Exception {
        mvc.perform(post("/products").header(ProductController.ADMIN_HEADER, TOKEN)
                        .contentType(MediaType.APPLICATION_JSON).content(NEW_PRODUCT))
                .andExpect(status().isCreated())
                .andExpect(header().exists("Location"))
                .andExpect(jsonPath("$.sku").value("SPI-PILI"));
        mvc.perform(post("/products").header(ProductController.ADMIN_HEADER, TOKEN)
                        .contentType(MediaType.APPLICATION_JSON).content(NEW_PRODUCT))
                .andExpect(status().isConflict());

        String cheaper = NEW_PRODUCT.replace("750", "650").replace("SPI-PILI", "SPI-BERBERE");
        mvc.perform(put("/products/a0000000-0000-4000-8000-000000000001")
                        .header(ProductController.ADMIN_HEADER, TOKEN)
                        .contentType(MediaType.APPLICATION_JSON).content(cheaper))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.priceCents").value(650));
        mvc.perform(put("/products/a0000000-0000-4000-8000-999999999999")
                        .header(ProductController.ADMIN_HEADER, TOKEN)
                        .contentType(MediaType.APPLICATION_JSON).content(NEW_PRODUCT))
                .andExpect(status().isNotFound());
        mvc.perform(put("/products/bad-id").header(ProductController.ADMIN_HEADER, TOKEN)
                        .contentType(MediaType.APPLICATION_JSON).content(NEW_PRODUCT))
                .andExpect(status().isNotFound());
    }

    @Test
    void adminEndpointsNeedTheToken() throws Exception {
        mvc.perform(post("/products").contentType(MediaType.APPLICATION_JSON).content(NEW_PRODUCT))
                .andExpect(status().isForbidden());
        mvc.perform(post("/products").header(ProductController.ADMIN_HEADER, "wrong")
                        .contentType(MediaType.APPLICATION_JSON).content(NEW_PRODUCT))
                .andExpect(status().isForbidden());
        mvc.perform(put("/products/" + SHEA).contentType(MediaType.APPLICATION_JSON).content(NEW_PRODUCT))
                .andExpect(status().isForbidden());
    }

    @Test
    void rejectsInvalidProducts() throws Exception {
        String invalid = """
                {"sku":"lower case","name":"","description":"x","category":"cars","origin":"x","priceCents":0,"emoji":"x"}
                """;
        mvc.perform(post("/products").header(ProductController.ADMIN_HEADER, TOKEN)
                        .contentType(MediaType.APPLICATION_JSON).content(invalid))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.details", hasSize(4)));
        mvc.perform(put("/products/" + SHEA).header(ProductController.ADMIN_HEADER, TOKEN)
                        .contentType(MediaType.APPLICATION_JSON).content("{}"))
                .andExpect(status().isBadRequest());
    }
}
