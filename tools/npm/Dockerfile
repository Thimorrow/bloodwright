FROM node:25.9.0-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends clang-16 lld-16 \
    libnss3 libatk-bridge2.0-0 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 \
    libxfixes3 libxrandr2 libgbm1 libasound2 libcups2 libpango-1.0-0 libcairo2 \
    && rm -rf /var/lib/apt/lists/*
ENV PATH="/usr/lib/llvm-16/bin:${PATH}"
