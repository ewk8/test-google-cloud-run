FROM ghcr.io/corentinth/it-tools:latest

ENV PORT=8080

COPY nginx.conf /etc/nginx/conf.d/default.conf.template

EXPOSE 8080

CMD ["sh", "-c", "sed \"s/__PORT__/${PORT:-8080}/g\" /etc/nginx/conf.d/default.conf.template > /etc/nginx/conf.d/default.conf && exec nginx -g 'daemon off;'"]
