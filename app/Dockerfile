FROM node:latest

LABEL Dev="DLamb"

WORKDIR /biiib

COPY . .

RUN apt-get update -qq && apt-get install ffmpeg -y

RUN npm install --legacy-peer-deps

RUN npm run build 

# Bundle the TS prompt extractor + searchTerms helper to scripts/.compiled so
# scripts/backfill-prompts.mjs can run the exact app extraction code without
# the SvelteKit toolchain (src/ is removed below; the compiled copy remains).
RUN npm run bundle:extractor

RUN rm -rf src/ static/ Dockerfile .svelte-kit/

CMD ["node", "build/index.js"]