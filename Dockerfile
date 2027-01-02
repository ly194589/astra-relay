FROM node:22-alpine

WORKDIR /app

COPY package.json server.js admin.html index.html growth.js mpay.js smtp.js google11da02a1e4a05376.html baidu_verify_codeva-0yRKW9CjQV.html ./

ENV NODE_ENV=production \
    PORT=8080

EXPOSE 8080

CMD ["node", "server.js"]
