FROM busybox:1.37
EXPOSE 8080
# Shows its settings, and prints its secret as a careless app would.
CMD ["sh", "-c", "mkdir -p /tmp/www && echo \"<h1>$GREETING $WEATHER_KEY</h1>\" > /tmp/www/index.html; echo \"key is $WEATHER_KEY\"; exec httpd -f -p 8080 -h /tmp/www"]
