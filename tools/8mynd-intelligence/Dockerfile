FROM python:3.12-slim
WORKDIR /app
COPY engine.py .
RUN useradd --uid 10001 --create-home intelligence && mkdir /data && chown intelligence:intelligence /data
USER intelligence
ENV INTELLIGENCE_DB=/data/intelligence.sqlite PYTHONUNBUFFERED=1
EXPOSE 8765
CMD ["python","engine.py","serve","--host","0.0.0.0","--schedule"]
