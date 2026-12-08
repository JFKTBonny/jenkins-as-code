package com.example.app;

import static org.hamcrest.Matchers.is;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.web.servlet.MockMvc;

@SpringBootTest
@AutoConfigureMockMvc
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_EACH_TEST_METHOD)
class TaskControllerTest {

    @Autowired
    private MockMvc mvc;

    @Test
    void indexAndHealthRespond() throws Exception {
        mvc.perform(get("/")).andExpect(status().isOk()).andExpect(jsonPath("$.service", is("spring-app")));
        mvc.perform(get("/health")).andExpect(status().isOk()).andExpect(jsonPath("$.status", is("UP")));
    }

    @Test
    void securityHeadersArePresent() throws Exception {
        mvc.perform(get("/health"))
            .andExpect(header().string("X-Content-Type-Options", "nosniff"))
            .andExpect(header().string("X-Frame-Options", "DENY"))
            .andExpect(header().exists("Content-Security-Policy"));
    }

    @Test
    void createListGetAndDeleteTask() throws Exception {
        mvc.perform(post("/api/tasks").contentType(MediaType.APPLICATION_JSON).content("{\"title\":\" Write tests \"}"))
            .andExpect(status().isCreated())
            .andExpect(header().string("Location", "/api/tasks/1"))
            .andExpect(jsonPath("$.title", is("Write tests")))
            .andExpect(jsonPath("$.done", is(false)));

        mvc.perform(get("/api/tasks")).andExpect(status().isOk()).andExpect(jsonPath("$.length()", is(1)));
        mvc.perform(get("/api/tasks/1")).andExpect(status().isOk()).andExpect(jsonPath("$.id", is(1)));

        mvc.perform(delete("/api/tasks/1")).andExpect(status().isNoContent());
        mvc.perform(get("/api/tasks/1")).andExpect(status().isNotFound());
        mvc.perform(delete("/api/tasks/1")).andExpect(status().isNotFound());
    }

    @Test
    void rejectsInvalidTitles() throws Exception {
        mvc.perform(post("/api/tasks").contentType(MediaType.APPLICATION_JSON).content("{\"title\":\"   \"}"))
            .andExpect(status().isBadRequest());
        mvc.perform(post("/api/tasks").contentType(MediaType.APPLICATION_JSON).content("{}"))
            .andExpect(status().isBadRequest());
        mvc.perform(post("/api/tasks").contentType(MediaType.APPLICATION_JSON))
            .andExpect(status().isBadRequest());
        String longTitle = "x".repeat(TaskController.MAX_TITLE_LENGTH + 1);
        mvc.perform(post("/api/tasks").contentType(MediaType.APPLICATION_JSON).content("{\"title\":\"" + longTitle + "\"}"))
            .andExpect(status().isBadRequest());
    }
}
