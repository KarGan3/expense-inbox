FROM node:22-alpine
WORKDIR /app
COPY package.json server.js ./
# Keep data in a mounted volume so it survives redeploys
ENV DATA_FILE=/data/data.json
ENV PORT=3000
RUN mkdir -p /data
EXPOSE 3000
CMD ["node", "server.js"]
