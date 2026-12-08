FROM node:18-alpine

WORKDIR /app

COPY package*.json ./

COPY src/ ./src/

ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

USER node

CMD ["npm", "start"]
