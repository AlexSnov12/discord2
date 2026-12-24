FROM node:22-alpine AS builder

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM nginx:alpine
# nginx.conf.template -> /etc/nginx/conf.d/default.conf al arrancar (envsubst de NGINX_LISTEN).
COPY nginx.conf.template /etc/nginx/templates/default.conf.template
ENV NGINX_LISTEN=127.0.0.1:80
COPY --from=builder /app/dist /usr/share/nginx/html

EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
